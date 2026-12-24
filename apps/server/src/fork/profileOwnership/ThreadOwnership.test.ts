import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { createAttachmentId, createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ProfileAccess from "../localProfiles/ProfileAccess.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ThreadOwnership from "./ThreadOwnership.ts";

it.effect(
  "loads existing threads as legacy and restores profile ownership across host restarts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "profile-restart-" });
      const path = (yield* Path.Path).join(directory, "statev2.sqlite");
      const pendingId = createPendingAttachmentId(".pdf");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
        interaction_mode, created_at, updated_at, payload_json
      ) VALUES
        ('old', 'project', 'Old', 'codex', 'codex', 'full-access', 'default', '2026-01-01', '2026-01-01', '{}'),
        ('new', 'project', 'New', 'codex', 'codex', 'full-access', 'default', '2026-01-01', '2026-01-01', '{}')`;
        const [a, b] = yield* Effect.all([ThreadOwnership.load, ThreadOwnership.load], {
          concurrency: "unbounded",
        });
        assert.strictEqual(a, b);
        yield* a.recordUpload("owner", pendingId);
        assert.isTrue(a.hasOwner("old"));
        assert.isFalse(a.hasOwner("missing"));
        yield* sql`INSERT INTO fork_profile_thread_owners (thread_id,profile_id) VALUES ('new','owner')`;
      }).pipe(Effect.provide(Sqlite.layerFromPath(path)));
      const restarted = yield* ThreadOwnership.load.pipe(
        Effect.provide(Sqlite.layerFromPath(path)),
      );
      assert.equal(restarted.ownerOf("old"), "legacy");
      assert.equal(restarted.ownerOf("new"), "owner");
      const oldId = createAttachmentId("old")!;
      const newId = createAttachmentId("new", ".txt")!;
      assert.isTrue(restarted.canReadAttachment("legacy", oldId));
      assert.isFalse(restarted.canReadAttachment("owner", oldId));
      for (const id of [newId, pendingId]) {
        assert.isTrue(restarted.canReadAttachment("owner", id));
        assert.isFalse(restarted.canReadAttachment("legacy", id));
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a rolled-back initialization cannot poison the ownership cache on a host without schedules",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY)`;
      const aborted = yield* sql.withTransaction(ThreadOwnership.load).pipe(Effect.exit);
      assert.equal(aborted._tag, "Failure");
      const index = yield* ThreadOwnership.load;
      assert.isFalse(index.hasTaskOwner("missing"));
      assert.deepEqual(yield* sql`SELECT * FROM fork_profile_thread_owners`, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "a Connect profile follows an approved device across session renewal and stops at reapproval",
  () =>
    Effect.gen(function* () {
      const host = yield* ProfileAccess.load;
      const sql = yield* SqlClient.SqlClient;
      const connect = (id: string, key: string) =>
        ProfileAccess.forPrincipal(host, {
          sessionId: AuthSessionId.make(id),
          subject: "cloud-connect",
          method: "dpop-access-token",
          proofKeyThumbprint: key,
        });
      yield* sql`INSERT INTO auth_connect_devices (proof_key_thumbprint, approved_at) VALUES ('first','2026-01-01'),('second','2026-01-01')`;
      const password = Redacted.make("only-in-the-test");
      const alice = yield* (yield* connect("one", "first")).handlers[
        WS_METHODS.localProfilesCreate
      ]({ name: "Alice", password });
      const renewed = yield* connect("two", "first");
      assert.equal(renewed.snapshot.activeId, alice.activeId);
      assert.isNull((yield* connect("three", "second")).snapshot.activeId);
      yield* renewed.handlers[WS_METHODS.localProfilesLock]();
      assert.isNull((yield* connect("one", "first")).snapshot.activeId);
      yield* (yield* connect("two", "first")).handlers[WS_METHODS.localProfilesUnlock]({
        id: alice.activeId!,
        password,
      });
      yield* sql`UPDATE auth_connect_devices SET approved_at='2026-02-01' WHERE proof_key_thumbprint='first'`;
      assert.isNull((yield* connect("four", "first")).snapshot.activeId);
      const desktop = (id: string) =>
        ProfileAccess.forPrincipal(host, {
          sessionId: AuthSessionId.make(id),
          subject: "desktop-bootstrap",
          method: "bearer-access-token",
        });
      yield* (yield* desktop("local")).handlers[WS_METHODS.localProfilesUnlock]({
        id: alice.activeId!,
        password,
      });
      assert.equal((yield* desktop("next-launch")).snapshot.activeId, alice.activeId);
      assert.isNull(
        (yield* ProfileAccess.forPrincipal(host, {
          sessionId: AuthSessionId.make("unpaired"),
          subject: "desktop-bootstrap",
          method: "browser-session-cookie",
        })).snapshot.activeId,
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSecretStore.layer.pipe(
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "profile-devices-" }),
            ),
          ),
          Sqlite.layerMemory,
        ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    ),
);

it.effect("only the uploading profile can sign, send and discard draft attachments", () =>
  Effect.gen(function* () {
    const host = yield* ProfileAccess.load;
    const session = (name: string) => ProfileAccess.forSession(host, name);
    const password = Redacted.make("only-in-the-test");
    yield* session("alice").handlers[WS_METHODS.localProfilesCreate]({ name: "Alice", password });
    yield* session("bob").handlers[WS_METHODS.localProfilesCreate]({ name: "Bob", password });
    const alice = session("alice");
    const bob = session("bob");
    const threadId = "draft";
    const pending = createPendingAttachmentId(".pdf");
    const inline = createAttachmentId(threadId)!;
    assert.isTrue(alice.allows(WS_METHODS.assetsPersistChatAttachments, { threadId }));
    assert.isFalse(session("locked").allows(WS_METHODS.attachmentsCreateUploadUrl, {}));
    yield* alice.recordUpload({ attachmentId: pending });
    yield* alice.recordDraft(threadId)([{ id: inline }]);
    for (const attachmentId of [inline, pending]) {
      const asset = { resource: { _tag: "attachment", attachmentId } };
      const attachments = [{ id: attachmentId }];
      const launch = { threadId, initialMessage: { attachments } };
      assert.isTrue(alice.allows(WS_METHODS.assetsCreateUrl, asset));
      assert.isTrue(alice.allows(ORCHESTRATION_V2_WS_METHODS.launchThread, launch));
      assert.isFalse(bob.allows(WS_METHODS.assetsCreateUrl, asset));
      assert.isFalse(bob.allows(ORCHESTRATION_V2_WS_METHODS.launchThread, launch));
      assert.isFalse(
        bob.allows(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "runtime-request.respond",
          attachmentsByQuestionId: { first: attachments },
        }),
      );
    }
    assert.isTrue(alice.allows(WS_METHODS.attachmentsDelete, { attachmentId: pending }));
    assert.isFalse(bob.allows(WS_METHODS.attachmentsDelete, { attachmentId: pending }));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "profile-assets-" })),
        ),
        Sqlite.layerMemory,
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
  ),
);
