import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { TerminalMetadataStreamEvent } from "@t3tools/contracts/terminal";
import { Identity } from "@t3tools/shared/fork/profileGitHub";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Predicate from "effect/Predicate";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import { ServerConfig } from "../../config.ts";
import * as ThreadOwnership from "../profileOwnership/ThreadOwnership.ts";
import { makeLocalProfiles } from "./LocalProfiles.ts";

export const load = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig;
  const secrets = yield* ServerSecretStore;
  const profiles = yield* Effect.promise(() => makeLocalProfiles(stateDir, secrets));
  const owners = yield* ThreadOwnership.load;
  return { profiles, owners, sql: yield* SqlClient.SqlClient };
});

type Host = Effect.Success<typeof load>;
export type Access = ReturnType<typeof forSession>;

// Only an authenticated Connect key survives session rotation. A new approval of the same
// key has a different approved_at, so removing a device also retires its profile selection.
export const forPrincipal = Effect.fn("ProfileAccess.forPrincipal")(function* (
  host: Host,
  principal: Pick<AuthenticatedSession, "sessionId" | "subject" | "method" | "proofKeyThumbprint">,
) {
  if (
    principal.subject === "cloud-connect" &&
    principal.method === "dpop-access-token" &&
    principal.proofKeyThumbprint
  ) {
    const [device] = yield* host.sql<{
      approved_at: string;
    }>`SELECT approved_at FROM auth_connect_devices WHERE proof_key_thumbprint = ${principal.proofKeyThumbprint}`.pipe(
      Effect.orDie,
    );
    if (device)
      return forSession(host, `connect:${principal.proofKeyThumbprint}:${device.approved_at}`);
  }
  // The host's own Electron backend replaces its local bearer session at every launch.
  if (principal.subject === "desktop-bootstrap" && principal.method === "bearer-access-token")
    return forSession(host, "desktop:local");
  return forSession(host, principal.sessionId);
});

export function forSession({ profiles, owners }: Host, sessionId: string) {
  const enabled = profiles.enabled();
  const selected = profiles.selection(sessionId);
  const activeId = selected();
  const login = activeId ? profiles.githubLogin(activeId) : undefined;
  const revision = activeId ? profiles.githubRevision(activeId) : undefined;
  const valid = () =>
    enabled === profiles.enabled() &&
    selected() === activeId &&
    (!activeId || revision === profiles.githubRevision(activeId));
  const invalidated = Effect.callback<void>((resume) => {
    const check = () => {
      if (!valid()) resume(Effect.void);
    };
    const unsubscribe = profiles.subscribe(check);
    check();
    return Effect.sync(unsubscribe);
  }).pipe(
    // Give the successful lock/unlock RPC time to flush before replacing its streams.
    Effect.andThen(Effect.sleep("350 millis")),
  );
  const canRead = (id: string) =>
    valid() &&
    (!enabled || (activeId !== null && owners.hasOwner(id) && owners.ownerOf(id) === activeId));
  const canReadTask = (id: string) =>
    valid() &&
    (!enabled ||
      (activeId !== null && owners.hasTaskOwner(id) && owners.taskOwnerOf(id) === activeId));
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    !enabled
      ? effect
      : effect.pipe(
          ThreadOwnership.asOwner(activeId ?? "locked"),
          Effect.provideService(Identity, {
            id: activeId ?? "locked",
            login,
            token: Effect.suspend(() =>
              activeId && valid() ? profiles.githubToken(activeId) : Effect.undefined,
            ),
          }),
        );
  const recordUpload = ({ attachmentId }: { readonly attachmentId: string }) =>
    activeId ? owners.recordUpload(activeId, attachmentId) : Effect.void;
  const recordDraft = (threadId: string) => (attachments: readonly { readonly id: string }[]) =>
    !activeId || owners.hasOwner(threadId)
      ? Effect.void
      : Effect.forEach(attachments, ({ id }) => owners.recordUpload(activeId, id), {
          discard: true,
        });
  const canReadAttachment = (id: unknown) =>
    activeId !== null && typeof id === "string" && owners.canReadAttachment(activeId, id);
  const canSend = (attachments: unknown) =>
    !Array.isArray(attachments) ||
    attachments.every((item: unknown) => Predicate.isObject(item) && canReadAttachment(item.id));
  const canSendMessage = (message: unknown) => {
    if (!Predicate.isObject(message)) return true;
    if (!canSend(message.attachments)) return false;
    const context = message.context;
    return (
      !Predicate.isObject(context) ||
      !Array.isArray(context.records) ||
      context.records.every(
        (record: unknown) =>
          !Predicate.isObject(record) ||
          record.attachmentId === undefined ||
          canReadAttachment(record.attachmentId),
      )
    );
  };
  const allows = (method: string, value: unknown): boolean => {
    if (!valid()) return false;
    if (!enabled || method.startsWith("localProfiles.")) return true;
    // Native provider histories on disk predate profiles and have no trusted owner.
    if (method === WS_METHODS.agentSessionsImport) return false;
    if (method.startsWith("scheduledTasks.") && method !== WS_METHODS.scheduledTasksSubscribe) {
      if (!activeId) return false;
      const taskId = Predicate.isObject(value) ? value.id : undefined;
      if (
        typeof taskId === "string" &&
        !canReadTask(taskId) &&
        !(method === WS_METHODS.scheduledTasksUpsert && !owners.hasTaskOwner(taskId))
      )
        return false;
    }
    const dispatch = method === ORCHESTRATION_V2_WS_METHODS.dispatchCommand;
    const launch = method === ORCHESTRATION_V2_WS_METHODS.launchThread;
    const persist = method === WS_METHODS.assetsPersistChatAttachments;
    if (
      (dispatch || launch || persist || method === WS_METHODS.attachmentsCreateUploadUrl) &&
      !activeId
    )
      return false;
    if (!Predicate.isObject(value)) return true;
    if (method === WS_METHODS.attachmentsDelete) return canReadAttachment(value.attachmentId);
    if (
      Predicate.isObject(value.resource) &&
      value.resource._tag === "attachment" &&
      !canReadAttachment(value.resource.attachmentId)
    )
      return false;
    if (dispatch || launch) {
      if (!canSendMessage(value) || !canSendMessage(value.initialMessage)) return false;
      if (
        Predicate.isObject(value.attachmentsByQuestionId) &&
        !Object.values(value.attachmentsByQuestionId).every(canSend)
      )
        return false;
    }
    // GitHub review threads and remote peer thread IDs are not local conversation IDs.
    if (
      method === WS_METHODS.pullRequestsThreadComments ||
      method === WS_METHODS.pullRequestsReplyToThread ||
      method === WS_METHODS.pullRequestsSetThreadResolution ||
      method === WS_METHODS.peerLinksSubscribeThread ||
      method === WS_METHODS.peerLinksThreadHistoryPage ||
      method === WS_METHODS.peerLinksThreadItem
    )
      return true;
    const creating = launch || (dispatch && value.type === "thread.create");
    const fork = dispatch && value.type === "thread.fork";
    for (const key of [
      "threadId",
      "parentThreadId",
      "sourceThreadId",
      "targetThreadId",
      "childThreadId",
      "senderThreadId",
      "rootThreadId",
    ]) {
      const id = value[key];
      if (typeof id !== "string" || canRead(id)) continue;
      if (
        !owners.hasOwner(id) &&
        ((key === "threadId" && (creating || persist)) || (key === "targetThreadId" && fork))
      )
        continue;
      return false;
    }
    for (const nested of [
      value.resource,
      value.context,
      value.sourcePlanRef,
      value.forkedFrom,
      value.agent,
    ]) {
      if (
        Predicate.isObject(nested) &&
        typeof nested.threadId === "string" &&
        !canRead(nested.threadId)
      )
        return false;
    }
    return true;
  };
  const rows = <T extends { readonly id: string }>(items: readonly T[]) =>
    items.filter((item) => canRead(item.id));
  const shellItem = (item: OrchestrationV2ShellStreamItem): OrchestrationV2ShellStreamItem => {
    if (
      item.kind === "thread.updated" ||
      item.kind === "thread.removed" ||
      item.kind === "thread.patched"
    ) {
      const id = item.kind === "thread.updated" ? item.thread.id : item.threadId;
      return canRead(id) ? item : { kind: "cursor", sequence: item.sequence };
    }
    return item;
  };
  const terminals = (event: TerminalMetadataStreamEvent): TerminalMetadataStreamEvent[] => {
    if (event.type === "snapshot")
      return [{ ...event, terminals: event.terminals.filter((t) => canRead(t.threadId)) }];
    return canRead(event.type === "upsert" ? event.terminal.threadId : event.threadId)
      ? [event]
      : [];
  };
  return {
    snapshot: { enabled, activeId },
    handlers: profiles.handlers(sessionId),
    provide,
    allows,
    invalidated,
    valid,
    canRead,
    canReadTask,
    recordUpload,
    recordDraft,
    rows,
    shellItem,
    terminals,
    filter: enabled ? canRead : undefined,
  };
}
