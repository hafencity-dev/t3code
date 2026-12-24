// fork: push-driven account rotation; all service access is injected.
import type {
  ProviderAccountAutoSwitch,
  ProviderAccountAutoSwitchEvent,
  ProviderAccountAutoSwitchLastSwitch,
  ProviderAccountBusyError,
  ProviderAccountDriver,
  ProviderAccountError,
  ProviderAccountGroup,
  ProviderAccountId,
} from "@t3tools/contracts/providerAccounts";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { ProviderAccountAutoSwitch as PersistedConfig } from "./ProviderAccountRegistry.ts";
import {
  type AutoSwitchThresholds,
  atAutoSwitchThreshold,
  chooseNextAccount,
  hasMeasuredUsage,
} from "./autoSwitchPolicy.ts";

export interface ProviderAccountAutoSwitchRead {
  readonly config: PersistedConfig;
  /** Must come from list(), which masks the previous active account's usage after a switch. */
  readonly group: ProviderAccountGroup;
  readonly loginInProgress: readonly string[];
  readonly probeBlocked?: ReadonlySet<ProviderAccountId>;
  readonly probeWakeAt?: ReadonlyMap<ProviderAccountId, number>;
  /**
   * False while the active account's usage is its stored measurement rather than the live
   * provider snapshot: masked right after a switch, or the snapshot reports another identity.
   */
  readonly activeUsageLive?: boolean;
}

export type ProviderAccountAutoSwitchState = Pick<
  ProviderAccountAutoSwitch,
  "state" | "message" | "pendingTargetAccountId" | "wakeAt" | "endgame"
>;

export interface ProviderAccountAutoSwitchDependencies {
  readonly read: (
    driver: ProviderAccountDriver,
  ) => Effect.Effect<ProviderAccountAutoSwitchRead, ProviderAccountError>;
  /** Resolves to the ids that got a new measurement; the others count as failed probes. */
  readonly refresh: (
    accountIds: readonly ProviderAccountId[],
  ) => Effect.Effect<ReadonlyArray<ProviderAccountId>, ProviderAccountError>;
  /** Re-reads the active account's live snapshot with the provider's probe caches dropped. */
  readonly refreshActive?: (driver: ProviderAccountDriver) => Effect.Effect<unknown>;
  /** Unlocked switch with interruptRunning:false; only restart-mode groups check busy. */
  readonly switchAccount: (
    accountId: ProviderAccountId,
  ) => Effect.Effect<unknown, ProviderAccountError | ProviderAccountBusyError>;
  /** Persist the successful automatic switch. */
  readonly persistLastSwitch: (
    driver: ProviderAccountDriver,
    lastSwitch: ProviderAccountAutoSwitchLastSwitch,
  ) => Effect.Effect<unknown, ProviderAccountError>;
  readonly withMutation: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly providerChanges: Stream.Stream<readonly ServerProvider[]>;
  /** Delivered after the session projection commits; restart-mode switches recheck busy. */
  readonly idleChanges: Stream.Stream<ProviderAccountDriver>;
  readonly publish: (event: ProviderAccountAutoSwitchEvent) => Effect.Effect<void>;
  /** Activity log hook; must never fail. Called after a switch committed or failed. */
  readonly recordSwitch?: (entry: ProviderAccountAutoSwitchActivity) => Effect.Effect<void>;
}

export interface ProviderAccountAutoSwitchActivity {
  readonly driver: ProviderAccountDriver;
  readonly outcome: "ok" | "failed";
  readonly from: { readonly id: ProviderAccountId; readonly label: string };
  readonly to: { readonly id: ProviderAccountId; readonly label: string };
  readonly trigger: ProviderAccountAutoSwitchLastSwitch["trigger"];
  readonly summary: string;
  readonly reason: string;
  readonly error?: string;
}

const drivers = ["claudeAgent", "codex", "antigravity"] as const;
const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
const minute = 60_000;
/** A switch's own snapshot refresh lands within seconds; after this the reactor re-reads it. */
const liveUsageGraceMs = minute;
/** First re-read interval while the active usage stays unknown; doubles up to the cap. */
const liveUsageRetryMs = 2 * minute;
const liveUsageRetryMaxMs = 30 * minute;
/** Unknown this long is logged once per episode. */
const liveUsageWarnMs = 5 * minute;

export const makeProviderAccountAutoSwitch = Effect.fn("makeProviderAccountAutoSwitch")(function* (
  deps: ProviderAccountAutoSwitchDependencies,
) {
  // Captured here so notify/clear never require a caller-owned scope for timers.
  const scope = yield* Effect.scope;
  const makeRuntime = Effect.fnUntraced(function* () {
    return {
      state: { state: "off" } as ProviderAccountAutoSwitchState,
      queue: yield* Queue.sliding<void>(1),
      generation: 0,
      enabled: false,
      thresholds: { thresholdPercent: 10, weeklyThresholdPercent: 2 } as AutoSwitchThresholds,
      needsIdle: false,
      usageKnown: false,
      recent: [] as number[],
      timer: undefined as Fiber.Fiber<void> | undefined,
      subscriptions: undefined as Fiber.Fiber<void> | undefined,
      pendingKey: undefined as string | undefined,
      // Since when the active account's live usage is unknown, and when to re-read it next.
      liveMissingSince: undefined as number | undefined,
      liveRetryAt: undefined as number | undefined,
      liveRetries: 0,
      liveWarned: false,
    };
  });
  const runtimes = {
    claudeAgent: yield* makeRuntime(),
    codex: yield* makeRuntime(),
    antigravity: yield* makeRuntime(),
  };
  let idleSubscription: Fiber.Fiber<void> | undefined;
  const needsIdle = (driver: ProviderAccountDriver) =>
    runtimes[driver].enabled && runtimes[driver].needsIdle;
  const notify = (driver: ProviderAccountDriver) =>
    Queue.offer(runtimes[driver].queue, undefined).pipe(Effect.asVoid);
  const stopTimer = Effect.fnUntraced(function* (driver: ProviderAccountDriver) {
    const runtime = runtimes[driver];
    const timer = runtime.timer;
    runtime.timer = undefined;
    if (timer) yield* Fiber.interrupt(timer);
  });
  const resetLiveUsage = (runtime: (typeof runtimes)[ProviderAccountDriver]) => {
    runtime.liveMissingSince = undefined;
    runtime.liveRetryAt = undefined;
    runtime.liveRetries = 0;
    runtime.liveWarned = false;
  };
  const clear = Effect.fnUntraced(function* (driver: ProviderAccountDriver) {
    const runtime = runtimes[driver];
    runtime.generation++;
    runtime.needsIdle = false;
    runtime.pendingKey = undefined;
    resetLiveUsage(runtime);
    runtime.state = { state: runtime.enabled ? "watching" : "off" };
    yield* stopTimer(driver);
  });
  const subscribe = Effect.fnUntraced(function* (
    driver: ProviderAccountDriver,
    instanceId: string,
  ) {
    const runtime = runtimes[driver];
    if (runtime.subscriptions) return;
    if (!idleSubscription) {
      idleSubscription = yield* deps.idleChanges.pipe(
        Stream.runForEach((changedDriver) =>
          needsIdle(changedDriver) ? notify(changedDriver) : Effect.void,
        ),
        Effect.forkIn(scope),
      );
    }
    let lastProviderKey: string | undefined;
    const providers = deps.providerChanges.pipe(
      Stream.runForEach((providers) =>
        Effect.gen(function* () {
          const provider = providers.find((item) => item.instanceId === instanceId);
          if (!provider || !runtime.enabled) return;
          const known = hasMeasuredUsage(
            driver,
            provider.usageLimits,
            runtime.thresholds.antigravityQuotaPool,
          );
          const becameKnown = !runtime.usageKnown && known;
          runtime.usageKnown = known;
          const low = atAutoSwitchThreshold(
            provider.usageLimits?.windows ?? [],
            runtime.thresholds,
            driver,
          );
          const key = `${provider.usageLimits?.checkedAt ?? ""}:${provider.auth.status}:${provider.auth.email ?? ""}:${provider.status}:${known}:${low}`;
          if (key === lastProviderKey && !becameKnown) return;
          lastProviderKey = key;
          // Waiting on the live snapshot: any new one may be it.
          if (runtime.liveMissingSince !== undefined) return yield* notify(driver);
          const now = yield* Clock.currentTimeMillis;
          if (
            becameKnown ||
            low ||
            provider.auth.status === "unauthenticated" ||
            provider.status === "error" ||
            (runtime.state.wakeAt !== undefined && Date.parse(runtime.state.wakeAt) <= now)
          )
            yield* notify(driver);
        }),
      ),
    );
    runtime.subscriptions = yield* providers.pipe(Effect.forkIn(scope));
  });
  const evaluate = Effect.fnUntraced(function* (driver: ProviderAccountDriver) {
    const runtime = runtimes[driver];
    const generation = runtime.generation;
    const probed = new Set<ProviderAccountId>();
    const failed = new Set<ProviderAccountId>();
    // At most two accounts per probe, and each account at most once per evaluation.
    // Account mutations invalidate this evaluation instead of extending its probe budget.
    let remainingProbes: number | undefined;
    let refreshedActive = false;
    yield* stopTimer(driver);
    while (generation === runtime.generation) {
      const next = yield* deps.withMutation(
        Effect.gen(function* () {
          if (generation !== runtime.generation) return;
          const { config, group, loginInProgress, probeBlocked, probeWakeAt, activeUsageLive } =
            yield* deps.read(driver);
          if (generation !== runtime.generation) return;
          runtime.enabled = config.enabled;
          runtime.thresholds = config;
          if (!config.enabled) {
            runtime.state = { state: "off" };
            runtime.needsIdle = false;
            runtime.pendingKey = undefined;
            if (runtime.subscriptions) {
              yield* Fiber.interrupt(runtime.subscriptions);
              runtime.subscriptions = undefined;
            }
            if (idleSubscription && !drivers.some((item) => runtimes[item].enabled)) {
              yield* Fiber.interrupt(idleSubscription);
              idleSubscription = undefined;
            }
            resetLiveUsage(runtime);
            return;
          }
          const active = group.accounts.find((account) => account.id === group.activeAccountId);
          runtime.usageKnown = hasMeasuredUsage(driver, active?.usage, config.antigravityQuotaPool);
          yield* subscribe(driver, group.instanceId);
          if (!active) {
            runtime.state = { state: "watching", message: "Waiting for an active account." };
            runtime.needsIdle = false;
            runtime.pendingKey = undefined;
            return;
          }
          remainingProbes ??= group.accounts.length;
          const now = yield* Clock.currentTimeMillis;
          // Stored numbers can't show the active account running low. Signed-out and API-key
          // accounts have nothing live to wait for.
          const liveUsage =
            active.status !== "ready" ||
            active.usage?.unavailable?.reason === "unsupported" ||
            (activeUsageLive !== false && runtime.usageKnown);
          if (liveUsage) resetLiveUsage(runtime);
          else runtime.liveMissingSince ??= now;
          runtime.recent = runtime.recent.filter((at) => at > now - 3_600_000);
          const view = (account: typeof active) => ({
            ...account,
            loginInProgress: loginInProgress.includes(account.id),
            // A failed refresh must not promote retained numbers to fresh via `probed`.
            ...(failed.has(account.id) && account.usage
              ? {
                  usage: {
                    ...account.usage,
                    unavailable: { reason: "probeFailed" as const },
                  },
                }
              : {}),
          });
          const decision = chooseNextAccount({
            now,
            config,
            active: liveUsage ? view(active) : { ...view(active), usage: undefined },
            candidates: group.accounts.map(view),
            probed,
            ...(probeBlocked ? { probeBlocked } : {}),
            ...(probeWakeAt ? { probeWakeAt } : {}),
            recentAutoSwitchAts: runtime.recent,
            providerLabel: { claudeAgent: "Claude", codex: "Codex", antigravity: "Antigravity" }[
              driver
            ],
            ...(config.lastSwitch ? { lastSwitchAt: Date.parse(config.lastSwitch.at) } : {}),
            ...(config.lastManualSwitchAt
              ? { lastManualSwitchAt: Date.parse(config.lastManualSwitchAt) }
              : {}),
          });
          runtime.needsIdle =
            group.switchMode === "restart" &&
            (active.status === "signedOut" ||
              active.status === "error" ||
              atAutoSwitchThreshold(active.usage?.windows ?? [], config, driver));
          if (decision.kind === "probe") return decision;
          if (decision.kind === "stay") {
            const since = runtime.liveMissingSince;
            const stuck = since !== undefined && now - since >= liveUsageGraceMs;
            if (stuck && deps.refreshActive && !refreshedActive) {
              const retryAt = runtime.liveRetryAt;
              if (retryAt === undefined || now >= retryAt) {
                runtime.liveRetryAt =
                  now + Math.min(liveUsageRetryMs * 2 ** runtime.liveRetries, liveUsageRetryMaxMs);
                runtime.liveRetries++;
                return { kind: "refreshActive" as const };
              }
            }
            if (stuck && !runtime.liveWarned && now - since >= liveUsageWarnMs) {
              runtime.liveWarned = true;
              yield* Effect.logWarning(
                "Provider account auto-switch can't see the active account's live usage",
                { driver, minutes: Math.floor((now - since) / minute) },
              );
            }
            // A "healthy" verdict from stored numbers would be a lying status line.
            const blind = stuck && decision.code === "healthy";
            const liveWakeAt =
              since === undefined
                ? undefined
                : stuck
                  ? (runtime.liveRetryAt ?? now + liveUsageRetryMs)
                  : since + liveUsageGraceMs;
            const reason = blind
              ? `Can't see ${active.label}'s current usage, so auto-switch can't tell when it runs low. Checking again in ${Math.max(1, Math.ceil(((liveWakeAt ?? now) - now) / minute))} min.`
              : decision.reason;
            const state = blind
              ? "waiting"
              : decision.code === "circuitBreaker"
                ? "paused"
                : decision.code === "healthy"
                  ? "watching"
                  : "waiting";
            const changed = runtime.state.state !== state || runtime.state.message !== reason;
            const shownWakeAt = blind ? liveWakeAt : decision.wakeAt;
            runtime.pendingKey = undefined;
            runtime.state = {
              state,
              message: reason,
              ...(shownWakeAt !== undefined ? { wakeAt: iso(shownWakeAt) } : {}),
              ...(decision.endgame ? { endgame: true as const } : {}),
            };
            const wakeAt = Math.min(decision.wakeAt ?? Infinity, liveWakeAt ?? Infinity);
            if (Number.isFinite(wakeAt) && wakeAt > now) {
              runtime.timer = yield* Effect.sleep(wakeAt - now).pipe(
                Effect.andThen(notify(driver)),
                Effect.forkIn(scope),
              );
            }
            if (
              changed &&
              (blind ||
                decision.code === "allExhausted" ||
                decision.code === "noCandidates" ||
                decision.code === "circuitBreaker")
            ) {
              yield* deps.publish({ _tag: "blocked", driver, reason });
            }
            return;
          }
          const target = group.accounts.find((account) => account.id === decision.targetAccountId);
          if (!target) return;
          // Hot switches preserve running sessions. Restart switches recheck busy under
          // this mutation; a turn starting between that check and settings patch is a v1 race.
          const switched = yield* deps.switchAccount(target.id).pipe(
            Effect.as(true),
            Effect.catchTags({
              ProviderAccountError: Effect.fn("providerAccounts.autoSwitch.failed")(
                function* (error) {
                  runtime.pendingKey = undefined;
                  runtime.state = {
                    state: "paused",
                    message: `Couldn't switch to ${target.label}: ${error.message}`,
                  };
                  yield* Effect.logWarning("Provider account auto-switch could not switch", {
                    driver,
                  });
                  if (deps.recordSwitch)
                    yield* deps.recordSwitch({
                      driver,
                      outcome: "failed",
                      from: active,
                      to: target,
                      trigger: decision.trigger,
                      summary: decision.summary,
                      reason: decision.reason,
                      error: error.message,
                    });
                  return false;
                },
              ),
              ProviderAccountBusyError: Effect.fn("providerAccounts.autoSwitch.busy")(
                function* (error) {
                  if (group.switchMode === "hot") return yield* error;
                  runtime.needsIdle = true;
                  runtime.state = {
                    state: "pending",
                    message: decision.reason,
                    pendingTargetAccountId: target.id,
                    ...(decision.endgame ? { endgame: true as const } : {}),
                  };
                  const key = `${target.id}:${error.runningTurnCount}:${decision.reason}`;
                  if (runtime.pendingKey !== key) {
                    runtime.pendingKey = key;
                    yield* deps.publish({
                      _tag: "pending",
                      driver,
                      toAccountId: target.id,
                      toLabel: target.label,
                      runningTurnCount: error.runningTurnCount,
                      reason: decision.reason,
                    });
                  }
                  return false;
                },
              ),
            }),
          );
          if (!switched) return;
          const at = yield* Clock.currentTimeMillis;
          runtime.recent.push(at);
          runtime.pendingKey = undefined;
          runtime.needsIdle = false;
          runtime.state = {
            state: "watching",
            message: decision.reason,
            ...(decision.endgame ? { endgame: true as const } : {}),
          };
          const lastSwitch = {
            at: iso(at),
            fromAccountId: active.id,
            toAccountId: target.id,
            trigger: decision.trigger,
            reason: decision.reason,
          };
          yield* deps.persistLastSwitch(driver, lastSwitch);
          if (deps.recordSwitch)
            yield* deps.recordSwitch({
              driver,
              outcome: "ok",
              from: active,
              to: target,
              trigger: decision.trigger,
              summary: decision.summary,
              reason: decision.reason,
            });
          yield* deps.publish({ _tag: "switched", driver, ...lastSwitch, toLabel: target.label });
          // Re-read via list(), never via the triggering provider snapshot.
          yield* notify(driver);
        }),
      );
      if (!next || generation !== runtime.generation) return;
      if (next.kind === "refreshActive") {
        refreshedActive = true;
        // Like probes, outside the mutation; the next pass re-reads whatever it published.
        yield* deps.refreshActive!(driver).pipe(Effect.catchCause(() => Effect.void));
        continue;
      }
      const ids = next.accountIds
        .filter((id) => !probed.has(id))
        .slice(0, Math.min(2, remainingProbes ?? 0));
      if (ids.length === 0) return;
      remainingProbes = (remainingProbes ?? 0) - ids.length;
      for (const id of ids) probed.add(id);
      // Network probes deliberately do not own the mutation semaphore. A probe that was
      // skipped (gated, stale) measured nothing, so its retained data must not look fresh.
      const measured = yield* deps
        .refresh(ids)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<ProviderAccountId> => []));
      for (const id of ids) if (!measured.includes(id)) failed.add(id);
    }
  });
  for (const driver of drivers) {
    yield* Queue.take(runtimes[driver].queue).pipe(
      Effect.andThen(
        evaluate(driver).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              runtimes[driver].pendingKey = undefined;
              runtimes[driver].state = {
                state: "paused",
                message: "Auto-switch could not check accounts. It will retry on the next update.",
              };
              yield* Effect.logWarning("Provider account auto-switch evaluation failed", cause);
            }),
          ),
        ),
      ),
      Effect.forever,
      Effect.forkIn(scope),
    );
    yield* notify(driver);
  }
  return {
    getState: (driver: ProviderAccountDriver) => runtimes[driver].state,
    needsIdle,
    notify,
    clear,
  };
});
