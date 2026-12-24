import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProfileAttachments from "./ProfileAttachments.ts";

class ProfileOwnershipError extends Schema.TaggedError<ProfileOwnershipError>()(
  "ProfileOwnershipError",
  {},
) {}

const LEGACY = "legacy";
const CurrentOwner = Context.Reference<string>("2code/CurrentOwner", {
  defaultValue: () => LEGACY,
});

// MCP agents may start independent root threads without a message or persisted lineage.
// Only the server's authenticated caller scope can supply this source.
const SourceThread = Context.Reference<string | null | undefined>("2code/SourceThread", {
  defaultValue: () => undefined,
});

export const asOwner =
  (profileId: string) =>
  <A, E, R>(operation: Effect.Effect<A, E, R>) =>
    operation.pipe(
      Effect.provideService(CurrentOwner, profileId),
      Effect.provideService(SourceThread, undefined),
    );

export const fromThread = (threadId: string | undefined) =>
  Effect.provideService(SourceThread, threadId ?? null);

const initialize = Effect.fn("ThreadOwnership.initialize")(function* (sql: SqlClient.SqlClient) {
  // Fork tables stay outside the upstream migration ledger and survive projection rebuilds.
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_profile_thread_owners (
      thread_id TEXT PRIMARY KEY NOT NULL,
      profile_id TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_profile_task_owners (
      task_id TEXT PRIMARY KEY NOT NULL,
      profile_id TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  const threads = yield* sql<{ thread_id: string; profile_id: string | null }>`
    SELECT t.thread_id, o.profile_id FROM orchestration_v2_projection_threads AS t
    LEFT JOIN fork_profile_thread_owners AS o ON o.thread_id = t.thread_id
  `;
  const schedules =
    yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'scheduled_tasks'`;
  const tasks =
    schedules.length === 0
      ? []
      : yield* sql<{ task_id: string; profile_id: string | null }>`
    SELECT t.task_id, o.profile_id FROM scheduled_tasks AS t
    LEFT JOIN fork_profile_task_owners AS o ON o.task_id = t.task_id
  `;
  const owners = new Map(threads.map((row) => [row.thread_id, row.profile_id ?? LEGACY]));
  const attachments = yield* ProfileAttachments.make(sql, owners);
  const taskOwners = new Map(tasks.map((row) => [row.task_id, row.profile_id ?? LEGACY]));
  const ownerOf = (threadId: string) => owners.get(threadId) ?? LEGACY;
  const taskOwnerOf = (taskId: string) => taskOwners.get(taskId) ?? LEGACY;
  const agentOwner = Effect.gen(function* () {
    const invocation = yield* Effect.serviceOption(McpInvocationContext);
    const source = yield* SourceThread;
    if (Option.isNone(invocation) && source === undefined) return undefined;
    const threadId = Option.isSome(invocation) ? invocation.value.thread?.threadId : source;
    return threadId == null ? LEGACY : ownerOf(threadId);
  });
  const caller = Effect.gen(function* () {
    return (yield* agentOwner) ?? (yield* CurrentOwner);
  });

  // Pending entries live only as long as their event. A rolled-back batch never
  // reaches publish, so neither its IDs nor its profile become visible to clients.
  const pending = new WeakMap<OrchestrationV2StoredEvent, string>();
  const persist = Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2StoredEvent>) {
    const agent = yield* agentOwner;
    for (const stored of events) {
      const { event } = stored;
      if (agent !== undefined && owners.has(event.threadId) && ownerOf(event.threadId) !== agent) {
        return yield* new ProfileOwnershipError();
      }
      if (event.type !== "thread.created") continue;
      const { lineage, forkedFrom, id } = event.payload;
      const parent =
        lineage.parentThreadId ??
        (forkedFrom?.type === "run" ? forkedFrom.threadId : undefined) ??
        (lineage.rootThreadId === id ? undefined : lineage.rootThreadId);
      // A child and its parent can be written by the same unpublished transaction.
      const owner =
        parent === undefined
          ? yield* caller
          : (owners.get(parent) ??
            (yield* sql<{ profile_id: string }>`
          SELECT profile_id FROM fork_profile_thread_owners WHERE thread_id = ${parent}
        `)[0]?.profile_id ??
            LEGACY);
      if ((agent !== undefined && agent !== owner) || (owners.has(id) && ownerOf(id) !== owner)) {
        return yield* new ProfileOwnershipError();
      }
      // Re-importing a deleted transcript emits thread.created again for the same owner.
      const claimed = yield* sql`
        INSERT INTO fork_profile_thread_owners (thread_id, profile_id) VALUES (${id}, ${owner})
        ON CONFLICT(thread_id) DO UPDATE SET profile_id = excluded.profile_id
        WHERE profile_id = excluded.profile_id
        RETURNING thread_id
      `;
      if (claimed.length === 0) return yield* new ProfileOwnershipError();
      pending.set(stored, owner);
    }
  });
  const publish = (events: ReadonlyArray<OrchestrationV2StoredEvent>) => {
    for (const stored of events) {
      if (stored.event.type !== "thread.created") continue;
      const owner = pending.get(stored);
      if (owner !== undefined) {
        owners.set(stored.event.payload.id, owner);
        attachments.indexThread(stored.event.payload.id, owner);
      }
      pending.delete(stored);
    }
  };

  const claimTask = (taskId: string, owner: string) =>
    sql`
    INSERT INTO fork_profile_task_owners (task_id, profile_id)
    VALUES (${taskId}, ${owner})
    ON CONFLICT(task_id) DO UPDATE SET profile_id = excluded.profile_id
    WHERE profile_id = excluded.profile_id
    RETURNING task_id
  `.pipe(Effect.map((rows) => rows.length === 1));

  return {
    ownerOf,
    canReadAttachment: attachments.canReadAttachment,
    recordUpload: attachments.recordUpload,
    hasOwner: (id: string) => owners.has(id),
    caller,
    agentOwner,
    persist,
    publish,
    taskOwnerOf,
    hasTaskOwner: (id: string) => taskOwners.has(id),
    claimTask,
    publishTask: (taskId: string, owner: string) => {
      taskOwners.set(taskId, owner);
    },
    filterAgentTasks: Effect.fn("ThreadOwnership.filterAgentTasks")(function* <
      T extends { readonly id: string },
    >(tasks: ReadonlyArray<T>) {
      const owner = yield* agentOwner;
      if (owner === undefined) return tasks;
      return tasks.filter((task) => taskOwners.get(task.id) === owner);
    }),
  };
});

const hosts = new WeakMap<
  SqlClient.SqlClient,
  Effect.Effect<Effect.Success<ReturnType<typeof initialize>>>
>();

// EventSink and the websocket layers share the host SQL client. Never share
// an index across environments or read the database on every stream event.
export const load = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  let index = hosts.get(sql);
  if (!index) {
    // Schema creation and the startup snapshot must outlive the requesting transaction.
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
      return yield* Effect.die(
        new Error("Initialize profile ownership before starting a transaction."),
      );
    }
    const candidate = yield* Effect.cached(initialize(sql).pipe(Effect.orDie));
    index = hosts.get(sql) ?? candidate;
    hosts.set(sql, index);
  }
  return yield* index.pipe(
    Effect.onError(() =>
      Effect.sync(() => {
        if (hosts.get(sql) === index) hosts.delete(sql);
      }),
    ),
  );
});
