import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type {
  ProjectionStoreV2Shape,
  ProjectionStoreThreadNotFoundError,
} from "../../orchestration-v2/ProjectionStore.ts";
import type * as ThreadOwnership from "./ThreadOwnership.ts";

// MCP handlers can read through either the thread management or orchestrator services.
// Keep permission checks at their shared store, before a hidden row can supply a title or ID.
export function guardAgentReads(
  store: ProjectionStoreV2Shape,
  ownership: Effect.Success<typeof ThreadOwnership.load>,
  unavailable: (id: ThreadId) => ProjectionStoreThreadNotFoundError,
): ProjectionStoreV2Shape {
  const visibleTo = (id: ThreadId, owner: string) =>
    ownership.hasOwner(id) && ownership.ownerOf(id) === owner;
  const allows = (id: ThreadId) =>
    ownership.agentOwner.pipe(Effect.map((owner) => owner === undefined || visibleTo(id, owner)));
  const check = (id: ThreadId) =>
    allows(id).pipe(
      Effect.flatMap((visible) => (visible ? Effect.void : Effect.fail(unavailable(id)))),
    );
  const byThread =
    <Args extends ReadonlyArray<unknown>, A, E>(
      read: (id: ThreadId, ...args: Args) => Effect.Effect<A, E>,
    ) =>
    (id: ThreadId, ...args: Args) =>
      check(id).pipe(Effect.andThen(() => read(id, ...args)));
  const visibleList = <T extends { readonly id: ThreadId }>(rows: ReadonlyArray<T>) =>
    ownership.agentOwner.pipe(
      Effect.map((owner) =>
        owner === undefined ? rows : rows.filter((row) => visibleTo(row.id, owner)),
      ),
    );
  const visibleIds = (ids: ReadonlyArray<ThreadId>) =>
    ownership.agentOwner.pipe(
      Effect.map((owner) => (owner === undefined ? ids : ids.filter((id) => visibleTo(id, owner)))),
    );
  return {
    ...store,
    listActiveThreads: (projectId, liveCandidatesOnly) =>
      store.listActiveThreads(projectId, liveCandidatesOnly).pipe(Effect.flatMap(visibleList)),
    listActiveShellIndex: () => store.listActiveShellIndex().pipe(Effect.flatMap(visibleList)),
    getThreadShell: (id) =>
      allows(id).pipe(
        Effect.flatMap((visible) => (visible ? store.getThreadShell(id) : Effect.succeed(null))),
      ),
    getThreadTitles: (ids) => visibleIds(ids).pipe(Effect.flatMap(store.getThreadTitles)),
    getThreadLinkMetadata: (ids) =>
      visibleIds(ids).pipe(Effect.flatMap(store.getThreadLinkMetadata)),
    getThreadRecords: (id, fields, filter) =>
      check(id).pipe(Effect.andThen(() => store.getThreadRecords(id, fields, filter))),
    getThread: byThread(store.getThread),
    getThreadProjection: byThread(store.getThreadProjection),
    getThreadSnapshot: byThread(store.getThreadSnapshot),
    getThreadSnapshotWindow: byThread(store.getThreadSnapshotWindow),
    getThreadHistoryPage: byThread(store.getThreadHistoryPage),
    getTimelinePage: byThread(store.getTimelinePage),
    getMessageCount: byThread(store.getMessageCount),
    getMessagesById: byThread(store.getMessagesById),
    getThreadAttachmentIds: byThread(store.getThreadAttachmentIds),
    getRunCount: byThread(store.getRunCount),
    getTurnItem: (input) =>
      check(input.threadId).pipe(Effect.andThen(() => store.getTurnItem(input))),
    searchThread: (input) =>
      check(input.threadId).pipe(Effect.andThen(() => store.searchThread(input))),
    searchThreadStream: (input) =>
      Stream.unwrap(check(input.threadId).pipe(Effect.as(store.searchThreadStream(input)))),
    findAppOwnedTaskThreadId: (taskId) =>
      store
        .findAppOwnedTaskThreadId(taskId)
        .pipe(
          Effect.flatMap((id) =>
            id === null
              ? Effect.succeed(null)
              : allows(id).pipe(Effect.map((visible) => (visible ? id : null))),
          ),
        ),
  };
}
