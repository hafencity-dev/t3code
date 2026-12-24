import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { WS_METHODS as methods } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import { shellEnvironment } from "./ProfileShell.ts";
import * as ProfileWorkspace from "./ProfileWorkspace.ts";
import { makeLocalProfiles } from "./LocalProfiles.ts";

const password = Redacted.make("profile-test-1");
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "2code-profiles-" });
  const secrets = yield* ServerSecretStore.ServerSecretStore.pipe(
    Effect.provide(ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layerTest(root, root)))),
  );
  const open = (dir = root) => Effect.promise(() => makeLocalProfiles(dir, secrets));
  const profiles = yield* open();
  const file = path.join(root, "fork", "local-profiles", "profiles.json");
  return {
    fs,
    file,
    path,
    open,
    profiles,
    a: profiles.handlers("a"),
    b: profiles.handlers("b"),
  };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("local profiles", (it) => {
  it.effect(
    "keeps a chat's command environment across terminals and partitions developer logins",
    () =>
      Effect.gen(function* () {
        const { a, b, profiles, fs, path, file } = yield* fixture;
        const alice = (yield* a[methods.localProfilesCreate]({ name: "Alice", password }))
          .activeId!;
        const bob = (yield* b[methods.localProfilesCreate]({ name: "Bob", password })).activeId!;
        const host = path.dirname(file);
        const workspace = (id: string) => profiles.workspace(id, null, host);
        const first = yield* workspace(alice);
        const second = yield* workspace(bob);
        expect(first.home).not.toBe(second.home);
        expect((yield* workspace("legacy")).home).not.toBe(first.home);
        yield* workspace("../other").pipe(Effect.flip);
        const marker = path.join(first.home, ".config", "personal");
        yield* fs.writeFileString(marker, "saved");
        expect(
          yield* fs.readFileString(
            path.join((yield* workspace(alice)).home, ".config", "personal"),
          ),
        ).toBe("saved");
        expect(yield* fs.exists(path.join(second.home, ".config", "personal"))).toBe(false);
        const base = {
          PATH: "/usr/bin:/bin",
          HOME: host,
          GIT_AUTHOR_EMAIL: "shared",
          GH_TOKEN: "host-only",
          SSH_AUTH_SOCK: "host-only",
          AWS_PROFILE: "host-only",
          SOME_OTHER_LOGIN: "host-only",
          T3CODE_THREAD_ID: "alice-chat",
          DEMO_TARGET: "dev",
        };
        const terminal = shellEnvironment(
          first,
          base,
          { DEMO_TARGET: "dev", GH_TOKEN: "host-only" },
          { CODEX_HOME: "shared-codex" },
        );
        expect(terminal.HOME).toBe(first.home);
        expect(terminal.CODEX_HOME).toBe("shared-codex");
        expect(terminal.DEMO_TARGET).toBe("dev");
        expect(terminal.T3CODE_THREAD_ID).toBe("alice-chat");
        expect(terminal.GIT_AUTHOR_EMAIL).toBeUndefined();
        expect(JSON.stringify(terminal)).not.toContain("host-only");
        const commands = yield* ProfileWorkspace.agentEnvironment.pipe(
          Effect.provideService(ProfileWorkspace.Workspace, (id) =>
            workspace(id === "alice-chat" ? alice : bob),
          ),
        );
        const shellConfig = yield* ProfileWorkspace.codexShellConfig.pipe(
          Effect.provideService(ProfileWorkspace.Workspace, (id) =>
            workspace(id === "alice-chat" ? alice : bob),
          ),
        );
        const agent = yield* commands("alice-chat", {
          ...base,
          CLAUDE_CONFIG_DIR: "shared-claude",
        });
        expect(agent.CLAUDE_CONFIG_DIR).toBe("shared-claude");
        expect(agent.GH_TOKEN).toBeUndefined();
        expect(agent.GIT_CONFIG_SYSTEM).toBe(terminal.GIT_CONFIG_SYSTEM);
        expect((yield* commands("bob-chat", base)).GIT_CONFIG_SYSTEM).toBe(second.defaults);
        const config = yield* shellConfig("alice-chat", base);
        expect(config["shell_environment_policy.set.HOME"]).toBe(first.home);
        expect(JSON.stringify(config)).not.toContain("host-only");
        expect(base.HOME).toBe(host);
      }),
  );
  it.effect(
    "a lock cancels an outstanding GitHub assignment and cannot be undone by its response",
    () =>
      Effect.gen(function* () {
        const { profiles, a } = yield* fixture;
        const id = (yield* a[methods.localProfilesCreate]({ name: "Alice", password })).activeId!;
        const started = Promise.withResolvers<void>();
        const response = Promise.withResolvers<Response>();
        const request: typeof globalThis.fetch = () => {
          started.resolve();
          return response.promise;
        };
        const assigning = yield* a[methods.localProfilesAssignGitHub]({
          password,
          token: Redacted.make("test-github-token"),
        }).pipe(
          Effect.provideService(FetchHttpClient.Fetch, request),
          Effect.flip,
          Effect.forkChild,
        );
        yield* Effect.promise(() => started.promise);
        yield* a[methods.localProfilesLock]();
        response.resolve(Response.json({ login: "octocat" }));
        expect((yield* Fiber.join(assigning)).message).toContain("locked");
        expect(profiles.current("a")).toBeNull();
        expect(profiles.githubLogin(id)).toBeUndefined();
      }),
  );
  it.effect("enables explicitly, isolates sessions and keeps passwords off disk", () =>
    Effect.gen(function* () {
      const { fs, file, open, profiles, a, b, path } = yield* fixture;
      expect(yield* a[methods.localProfilesList]()).toEqual({
        enabled: false,
        profiles: [],
        activeId: "legacy",
      });
      expect(yield* fs.exists(file)).toBe(false);
      const changes: (string | null)[] = [];
      const unsubscribe = profiles.subscribe(() => changes.push(profiles.current("b")));
      const created = yield* a[methods.localProfilesCreate]({ name: " Test ", password });
      const id = created.activeId!;
      expect(created.profiles).toEqual([{ name: "Test", id }]);
      expect((yield* open()).current("a")).toBe(id);
      expect(profiles.current("b")).toBeNull();
      expect(
        yield* Effect.isFailure(b[methods.localProfilesCreate]({ name: "test", password })),
      ).toBe(true);
      yield* b[methods.localProfilesUnlock]({ id: "legacy", password: Redacted.make("") });
      yield* b[methods.localProfilesUnlock]({ id, password });
      expect(changes).toEqual([null, "legacy", id]);
      unsubscribe();
      const newPassword = Redacted.make("updated-password");
      yield* a[methods.localProfilesChangePassword]({ id, password, newPassword });
      expect(profiles.current("b")).toBeNull();
      expect(profiles.current("a")).toBe(id);
      expect(yield* Effect.isFailure(b[methods.localProfilesUnlock]({ id, password }))).toBe(true);
      yield* a[methods.localProfilesLock]();
      expect(profiles.current("a")).toBeNull();
      const data = yield* fs.readFileString(file);
      expect(data).not.toContain(Redacted.value(password));
      expect(data).not.toContain(Redacted.value(newPassword));
      const copy = yield* fs.makeTempDirectoryScoped();
      yield* fs.copy(path.dirname(path.dirname(file)), path.join(copy, "fork"));
      const reopened = yield* open(copy);
      expect(reopened.current("a")).toBeNull();
      expect(reopened.current("b")).toBeNull();
      expect(
        (yield* reopened.handlers("b")[methods.localProfilesUnlock]({ id, password: newPassword }))
          .activeId,
      ).toBe(id);
    }),
  );

  it.effect("restores only the last unlocked profile per device and persists manual locks", () =>
    Effect.gen(function* () {
      const { fs, file, open, profiles, path } = yield* fixture;
      const restart = Effect.fnUntraced(function* () {
        const copy = yield* fs.makeTempDirectoryScoped();
        yield* fs.copy(path.dirname(path.dirname(file)), path.join(copy, "fork"));
        return yield* open(copy);
      });
      const device = "connect:private-device-key:approved";
      const other = "second-session";
      const first = profiles.handlers(device);
      const alice = (yield* first[methods.localProfilesCreate]({ name: "Alice", password }))
        .activeId!;
      const second = profiles.handlers(other);
      const bob = (yield* second[methods.localProfilesCreate]({ name: "Bob", password })).activeId!;
      yield* TestClock.adjust("30 days");
      const reopened = yield* restart();
      expect(reopened.current(device)).toBe(alice);
      expect(reopened.current(other)).toBe(bob);
      expect(reopened.current("unknown")).toBeNull();
      const raw = yield* fs.readFileString(file);
      expect(raw).not.toContain("private-device-key");
      expect(raw).not.toContain(other);
      yield* first[methods.localProfilesUnlock]({ id: bob, password });
      expect((yield* restart()).current(device)).toBe(bob);
      yield* first[methods.localProfilesLock]();
      const locked = yield* restart();
      expect(locked.current(device)).toBeNull();
      expect(locked.current(other)).toBe(bob);
      const beforeGrants = Schema.fromJsonString(
        Schema.Struct({ version: Schema.Number, profiles: Schema.Array(Schema.Unknown) }),
      );
      const legacyCopy = yield* fs.makeTempDirectoryScoped();
      const original = path.join(legacyCopy, "fork", "local-profiles");
      yield* fs.makeDirectory(original, { recursive: true });
      yield* fs.writeFileString(
        path.join(original, "profiles.json"),
        yield* Schema.decodeEffect(beforeGrants)(raw).pipe(
          Effect.flatMap(Schema.encodeEffect(beforeGrants)),
        ),
      );
      const previousVersion = yield* open(legacyCopy);
      expect(previousVersion.current(other)).toBeNull();
      expect(
        (yield* previousVersion.handlers(other)[methods.localProfilesUnlock]({ id: bob, password }))
          .activeId,
      ).toBe(bob);
    }),
  );

  it.effect("throttles failed attempts across sessions without blocking other profiles", () =>
    Effect.gen(function* () {
      const { a, b } = yield* fixture;
      const id = (yield* a[methods.localProfilesCreate]({ name: "Alice", password })).activeId!;
      for (let n = 0; n < 5; n++) {
        yield* b[methods.localProfilesUnlock]({ id, password: Redacted.make("bad") }).pipe(
          Effect.flip,
        );
      }
      const blocked = yield* a[methods.localProfilesUnlock]({ id, password }).pipe(Effect.flip);
      expect(blocked.message).toMatch(/Too many attempts/);
      yield* b[methods.localProfilesCreate]({ name: "Bob", password });
      yield* TestClock.adjust("31 seconds");
      expect((yield* b[methods.localProfilesUnlock]({ id, password })).activeId).toBe(id);
    }),
  );

  it.effect(
    "verifies GitHub after password validation, keeps tokens out of metadata and disconnects",
    () =>
      Effect.gen(function* () {
        const { a, b, fs, file, profiles } = yield* fixture;
        const token = Redacted.make("github-test-placeholder");
        const id = (yield* a[methods.localProfilesCreate]({ name: "Alice", password })).activeId!;
        const calls: string[] = [];
        const request: typeof globalThis.fetch = async (url, init) => {
          calls.push(String(url));
          expect(init?.redirect).toBe("error");
          expect(new Headers(init?.headers).get("Authorization")).toBe(
            "Bearer github-test-placeholder",
          );
          return Response.json({ login: "octocat" });
        };
        const assign = (p: typeof password, value = token) =>
          a[methods.localProfilesAssignGitHub]({ password: p, token: value }).pipe(
            Effect.provideService(FetchHttpClient.Fetch, request),
          );
        yield* assign(Redacted.make("wrong")).pipe(Effect.flip);
        expect(calls).toEqual([]);
        const workspace = yield* profiles.workspace(id, "/usr/bin/gh", file);
        expect(yield* fs.readFileString(workspace.binding)).toBe("");
        const mapped = yield* assign(password);
        const binding = yield* fs.readFileString(workspace.binding);
        expect(binding).not.toContain(Redacted.value(token));
        expect(yield* fs.readFileString(binding.trim())).toBe(Redacted.value(token));
        expect(yield* fs.readFileString(workspace.defaults)).toContain("octocat");
        yield* assign(password, Redacted.make(""));
        expect(yield* fs.readFileString(workspace.binding)).toBe("");
        expect(yield* fs.exists(binding.trim())).toBe(false);
        yield* assign(password);
        expect(calls).toEqual(["https://api.github.com/user", "https://api.github.com/user"]);
        expect(mapped.profiles).toEqual([{ name: "Alice", id, githubLogin: "octocat" }]);
        expect(yield* fs.readFileString(file)).not.toContain(Redacted.value(token));
        expect(profiles.githubLogin(id)).toBe("octocat");
        expect(Redacted.value((yield* profiles.githubToken(id))!)).toBe(Redacted.value(token));
        const other = yield* b[methods.localProfilesCreate]({ name: "Bob", password });
        expect(yield* profiles.githubToken(other.activeId!)).toBeUndefined();
        yield* assign(password, Redacted.make(""));
        expect(profiles.githubLogin(id)).toBeUndefined();
        expect(yield* profiles.githubToken(id)).toBeUndefined();
      }),
  );
});
