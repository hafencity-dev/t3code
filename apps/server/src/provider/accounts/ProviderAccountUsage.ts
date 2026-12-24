// fork: provider accounts
import * as Schema from "effect/Schema";
import {
  type AntigravityQuotaPool,
  ProviderAccountError,
  ProviderAccountId,
} from "@t3tools/contracts/providerAccounts";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { usageProbeFailureDetails } from "../../fork/claudeUsageProbe.ts";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { hasClaudeManagedMcpConfig, makeClaudeEnvironment } from "../Drivers/ClaudeHome.ts";
import { readClaudeSettingsEnv } from "../Drivers/ClaudeSkills.ts";
import { resolveClaudeSdkExecutablePath } from "../Drivers/ClaudeExecutable.ts";
import * as Semaphore from "effect/Semaphore";
import {
  claudeAuthMetadata,
  claudeProbeSpawnVia,
  buildClaudeCapabilitiesProbeQueryOptions,
} from "../ClaudeProvider.ts";
import { codexPlanLabel, withCodexAppServerClient } from "../CodexProvider.ts";
import {
  claudeUsageResponseToLimits,
  resolveClaudeUsageSubscriptionType,
} from "../claudeUsageLimits.ts";
import { codexRateLimitsToLimits } from "../codexUsageLimits.ts";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { inactiveUsageStaleness } from "@t3tools/shared/fork/accountUsageWindows";

class ClaudeAccountUsageProbeError extends Schema.TaggedError<ClaudeAccountUsageProbeError>()(
  "ClaudeAccountUsageProbeError",
  { cause: Schema.Defect() },
) {}

export interface AccountUsage {
  readonly lastAttemptAt?: number | undefined;
  readonly consecutiveFailures?: number | undefined;
  readonly nextAllowedAt?: number | undefined;
  readonly lastFailureKind?: "rateLimited" | "failed" | undefined;
  readonly checkedAt: string;
  readonly email?: string | undefined;
  readonly plan?: string | undefined;
  readonly usage?: ServerProviderUsageLimits | undefined;
  readonly status: "ready" | "signedOut" | "error";
}

export type AccountUsageProbeInput = {
  readonly homePath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
} & (
  | { readonly driver: "claudeAgent"; readonly settings: ClaudeSettings }
  | { readonly driver: "codex"; readonly settings: CodexSettings }
);

/** Uses the same CLI protocols and limit mappers as the provider snapshots. */
export const probeAccountUsage = Effect.fn("providerAccounts.probeUsage")(function* (
  input: AccountUsageProbeInput,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (input.driver === "claudeAgent") {
    // The snapshot probe intentionally swallows optional usage failures. This gate must
    // observe the SDK rejection itself so a 429 cannot look like a successful refresh.
    const environment = yield* makeClaudeEnvironment(
      { ...input.settings, homePath: input.homePath },
      input.environment,
    );
    const executablePath = yield* resolveClaudeSdkExecutablePath(
      input.settings.binaryPath,
      environment,
    );
    const managedMcpConfig = yield* hasClaudeManagedMcpConfig();
    const spawnVia = yield* claudeProbeSpawnVia;
    const { query: claudeQuery } = yield* Effect.tryPromise({
      try: () => import("@anthropic-ai/claude-agent-sdk"),
      catch: (cause) => new ClaudeAccountUsageProbeError({ cause }),
    });
    const result = yield* Effect.tryPromise({
      try: async (signal) => {
        const abort = new AbortController();
        const cancel = () => abort.abort();
        signal.addEventListener("abort", cancel, { once: true });
        try {
          const q = claudeQuery({
            // oxlint-disable-next-line require-yield -- Keep the SDK input open without sending a user message during the usage probe.
            prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
              await new Promise<void>((resolve) => {
                if (abort.signal.aborted) resolve();
                else abort.signal.addEventListener("abort", () => resolve(), { once: true });
              });
            })(),
            options: buildClaudeCapabilitiesProbeQueryOptions({
              executablePath,
              abortController: abort,
              environment,
              cwd: input.cwd,
              managedMcpConfig,
              spawnVia,
            }),
          });
          const init = await q.initializationResult();
          const account = init.account;
          if (!account?.email && !account?.tokenSource && !account?.subscriptionType)
            return undefined;
          const usage = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
            skipBehaviors: true,
          });
          return { ...account, usage };
        } finally {
          signal.removeEventListener("abort", cancel);
          abort.abort();
        }
      },
      catch: (cause) => new ClaudeAccountUsageProbeError({ cause }),
    });
    if (!result) return { checkedAt, status: "signedOut" } satisfies AccountUsage;
    const subscriptionType = resolveClaudeUsageSubscriptionType(
      result.subscriptionType,
      result.usage.subscription_type,
    );
    const auth = claudeAuthMetadata({
      subscriptionType,
      authMethod: result.tokenSource,
      apiKeySource: result.apiKeySource,
    });
    const plan = auth?.label;
    const baseUrl =
      (yield* readClaudeSettingsEnv(
        { ...input.settings, homePath: input.homePath },
        input.cwd,
        environment,
      )).ANTHROPIC_BASE_URL ?? environment.ANTHROPIC_BASE_URL;
    const endpoint = URL.parse(baseUrl?.trim() ?? "");
    const customEndpoint =
      endpoint !== null &&
      (endpoint.protocol === "http:" || endpoint.protocol === "https:") &&
      endpoint.hostname !== "api.anthropic.com";
    const apiProvider = (result as { readonly apiProvider?: string }).apiProvider;
    const usageSubscriptionType =
      !customEndpoint &&
      (apiProvider === undefined || apiProvider === "firstParty") &&
      auth?.type !== "apiKey"
        ? subscriptionType
        : undefined;
    return {
      checkedAt,
      status: "ready",
      ...(result.email ? { email: result.email } : {}),
      ...(plan ? { plan } : {}),
      usage: result.usage
        ? claudeUsageResponseToLimits({
            response: result.usage,
            checkedAt,
            subscriptionType: usageSubscriptionType,
          }).limits
        : makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
    } satisfies AccountUsage;
  }
  const { client } = yield* withCodexAppServerClient({
    binaryPath: input.settings.binaryPath,
    launchArgs: input.settings.launchArgs,
    homePath: input.homePath,
    cwd: input.cwd,
    environment: input.environment,
  });
  const { account } = yield* client.request("account/read", {});
  if (!account) return { checkedAt, status: "signedOut" } satisfies AccountUsage;
  if (account.type !== "chatgpt") {
    return {
      checkedAt,
      status: "ready",
      usage: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
    } satisfies AccountUsage;
  }
  const response = yield* client.request("account/rateLimits/read", null);
  const plan = codexPlanLabel(account.planType);
  return {
    checkedAt,
    status: "ready",
    ...(account.email ? { email: account.email } : {}),
    ...(plan ? { plan } : {}),
    usage: codexRateLimitsToLimits({
      snapshot: response.rateLimits,
      rateLimitsByLimitId: response.rateLimitsByLimitId,
      resetCredits: response.rateLimitResetCredits,
      checkedAt,
    }),
  } satisfies AccountUsage;
}, Effect.scoped);

/** Thrown by a probe whose account was checked out while it ran; its result is dropped. */
export class AccountUsageProbeStaleError extends Schema.TaggedError<AccountUsageProbeStaleError>()(
  "AccountUsageProbeStaleError",
  { message: Schema.String },
) {}

const isAccountUsageProbeStale = Schema.is(AccountUsageProbeStaleError);

/** The shared probe budget: at most `MAX_ATTEMPTS` inactive probes per rolling window. */
export const ACCOUNT_USAGE_BUDGET_WINDOW_MS = 5 * 60_000;

/** Staleness of a stored inactive measurement, under the one shared rule. */
export function storedUsageStaleness(
  usage: Pick<AccountUsage, "checkedAt" | "usage">,
  now: number,
  includeFableUsage = false,
  antigravityQuotaPool?: AntigravityQuotaPool,
) {
  return inactiveUsageStaleness(
    { checkedAt: usage.checkedAt, windows: usage.usage?.windows ?? [] },
    now,
    includeFableUsage,
    antigravityQuotaPool,
  );
}
const MANUAL_FLOOR_MS = 60_000;
const MAX_ATTEMPTS = 4;

/** Newer measurements and newer attempts are independent: a live snapshot must not erase backoff. */
function newest(cached: AccountUsage | undefined, previous: AccountUsage | undefined) {
  if (!cached) return previous;
  if (!previous) return cached;
  const measurement =
    Date.parse(previous.checkedAt) > Date.parse(cached.checkedAt) ? previous : cached;
  const attempt = (previous.lastAttemptAt ?? -1) > (cached.lastAttemptAt ?? -1) ? previous : cached;
  if (attempt.lastAttemptAt === undefined) return measurement;
  const { lastFailureKind: _discard, ...base } = measurement;
  return {
    ...base,
    lastAttemptAt: attempt.lastAttemptAt,
    consecutiveFailures: attempt.consecutiveFailures ?? 0,
    nextAllowedAt: attempt.nextAllowedAt ?? 0,
    ...(attempt.lastFailureKind ? { lastFailureKind: attempt.lastFailureKind } : {}),
  };
}

/** The only admission gate for inactive probes; skipped requests never enter a queue. */
export const makeAccountUsageCache = <E, R>(dependencies: {
  readonly probe: (id: ProviderAccountId) => Effect.Effect<AccountUsage, E, R>;
  readonly allowActive?: boolean;
}) => {
  const permits = Semaphore.makeUnsafe(2);
  const lock = Semaphore.makeUnsafe(1);
  const cache = new Map<ProviderAccountId, AccountUsage>();
  const pending = new Map<ProviderAccountId, Effect.Effect<AccountUsage | undefined, never, R>>();
  const attempts: Array<{ at: number }> = [];
  const pendingUntil = new Map<ProviderAccountId, number>();
  const recentAttempts = (now: number) =>
    attempts.filter(({ at }) => at > now - ACCOUNT_USAGE_BUDGET_WINDOW_MS);
  const budgetAt = (now: number) => {
    const recent = recentAttempts(now);
    return recent.length >= MAX_ATTEMPTS
      ? recent[recent.length - MAX_ATTEMPTS]!.at + ACCOUNT_USAGE_BUDGET_WINDOW_MS
      : 0;
  };
  // Manual refreshes wait only for the 60s floor and failure backoff; staleness gates the rest.
  // A success's stored nextAllowedAt is ignored so older values never block them.
  const accountAt = (
    prior: AccountUsage | undefined,
    now: number,
    force = false,
    includeFableUsage = false,
    antigravityQuotaPool?: AntigravityQuotaPool,
  ) => {
    const staleness =
      !force && prior && (prior.usage || prior.status === "signedOut") && !prior.lastFailureKind
        ? storedUsageStaleness(prior, now, includeFableUsage, antigravityQuotaPool)
        : undefined;
    return Math.max(
      prior?.lastFailureKind ? (prior.nextAllowedAt ?? 0) : 0,
      prior?.lastAttemptAt === undefined ? 0 : prior.lastAttemptAt + MANUAL_FLOOR_MS,
      staleness && !staleness.stale ? staleness.staleAt : 0,
    );
  };
  const nextAllowedAt = (
    id: ProviderAccountId,
    now: number,
    previous?: AccountUsage,
    force = false,
    antigravityQuotaPool?: AntigravityQuotaPool,
  ) =>
    Math.max(
      accountAt(newest(cache.get(id), previous), now, force, false, antigravityQuotaPool),
      budgetAt(now),
      pendingUntil.get(id) ?? 0,
    );
  const canProbe = (
    id: ProviderAccountId,
    now: number,
    previous?: AccountUsage,
    force = false,
    antigravityQuotaPool?: AntigravityQuotaPool,
  ) => !pending.has(id) && now >= nextAllowedAt(id, now, previous, force, antigravityQuotaPool);

  /** `measured` is true only when this call produced (or joined) a new successful measurement. */
  const refreshMeasured = Effect.fn("providerAccounts.refreshCachedUsage")(function* (input: {
    readonly id: ProviderAccountId;
    readonly active: boolean;
    readonly previous?: AccountUsage;
    readonly force?: boolean;
    readonly includeFableUsage?: boolean;
    readonly antigravityQuotaPool?: AntigravityQuotaPool | undefined;
  }) {
    if (input.active && !dependencies.allowActive)
      return { usage: input.previous, measured: false };
    const { effect, probing } = yield* lock.withPermit(
      Effect.gen(function* () {
        const prior = newest(cache.get(input.id), input.previous);
        if (prior) cache.set(input.id, prior);
        const inFlight = pending.get(input.id);
        if (inFlight) return { effect: inFlight, probing: true };
        const now = yield* Clock.currentTimeMillis;
        if (
          now <
          Math.max(
            accountAt(prior, now, input.force, input.includeFableUsage, input.antigravityQuotaPool),
            budgetAt(now),
          )
        )
          return { effect: Effect.succeed(prior), probing: false };
        // Reserve the attempt before releasing the admission lock, not after the probe finishes.
        while (attempts.length && attempts[0]!.at <= now - ACCOUNT_USAGE_BUDGET_WINDOW_MS)
          attempts.shift();
        const attempt = { at: now };
        attempts.push(attempt);
        // Verifies the probe rate in debug logs: probes admitted in the last budget window.
        yield* Effect.logDebug("Provider account usage probe admitted", {
          accountId: input.id,
          probesLast5Minutes: attempts.length,
          forced: input.force === true,
        });
        const memo = yield* Effect.gen(function* () {
          attempt.at = yield* Clock.currentTimeMillis;
          pendingUntil.set(input.id, attempt.at + ACCOUNT_USAGE_BUDGET_WINDOW_MS);
          return yield* dependencies.probe(input.id).pipe(Effect.timeout(20_000));
        }).pipe(
          permits.withPermit,
          Effect.filterOrFail(
            (value) => value.usage?.unavailable?.reason !== "probeFailed",
            (value) =>
              new ProviderAccountError({
                message: value.usage?.unavailable?.message ?? "Usage probe failed",
              }),
          ),
          Effect.map((value): AccountUsage => {
            const { lastFailureKind: _discard, ...measurement } = value;
            return {
              ...measurement,
              lastAttemptAt: attempt.at,
              consecutiveFailures: 0,
              nextAllowedAt: attempt.at + MANUAL_FLOOR_MS,
            };
          }),
          Effect.catch((error) =>
            Effect.gen(function* () {
              // A stale result is neither a measurement nor a failure; the attempt still counted.
              if (isAccountUsageProbeStale(error)) return undefined;
              const failedAt = yield* Clock.currentTimeMillis;
              const { rateLimited, retryAt } = usageProbeFailureDetails(error, failedAt);
              const consecutiveFailures = (prior?.consecutiveFailures ?? 0) + 1;
              const cap = (rateLimited ? 120 : 60) * 60_000;
              const delay = Math.min(
                cap,
                (rateLimited ? 15 : 5) * 60_000 * 2 ** Math.min(consecutiveFailures - 1, 10),
              );
              const checkedAt = prior?.checkedAt ?? DateTime.formatIso(yield* DateTime.now);
              return {
                ...prior,
                checkedAt,
                status: prior?.status ?? "error",
                lastAttemptAt: attempt.at,
                consecutiveFailures,
                nextAllowedAt: Math.max(failedAt + delay, rateLimited ? retryAt : 0),
                lastFailureKind: rateLimited ? "rateLimited" : "failed",
                usage: {
                  ...(prior?.usage ?? { checkedAt, windows: [] }),
                  unavailable: {
                    reason: "probeFailed",
                    message: "Could not refresh account usage.",
                  },
                },
              } satisfies AccountUsage;
            }),
          ),
          Effect.tap((value) =>
            Effect.sync(() => {
              if (value) cache.set(input.id, value);
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              pending.delete(input.id);
              pendingUntil.delete(input.id);
            }),
          ),
          Effect.cached,
        );
        pending.set(input.id, memo);
        pendingUntil.set(input.id, now + ACCOUNT_USAGE_BUDGET_WINDOW_MS);
        return { effect: memo, probing: true };
      }),
    );
    const usage = yield* effect;
    return { usage, measured: probing && usage !== undefined && !usage.lastFailureKind };
  });
  const refresh = (input: Parameters<typeof refreshMeasured>[0]) =>
    refreshMeasured(input).pipe(Effect.map(({ usage }) => usage));

  return {
    refresh,
    refreshMeasured,
    get: (id: ProviderAccountId) => cache.get(id),
    observeMeasurement: (
      id: ProviderAccountId,
      measurement: AccountUsage,
      prior?: AccountUsage,
    ) => {
      cache.set(id, {
        ...measurement,
        ...(prior?.lastAttemptAt === undefined ? {} : { lastAttemptAt: prior.lastAttemptAt }),
        consecutiveFailures: 0,
        nextAllowedAt:
          prior?.lastAttemptAt === undefined ? 0 : prior.lastAttemptAt + MANUAL_FLOOR_MS,
      });
    },
    canProbe,
    nextAllowedAt,
    /** Probes admitted in the rolling budget window, for tests and diagnostics. */
    recentProbeCount: (now: number) => recentAttempts(now).length,
    forget: (id: ProviderAccountId) => cache.delete(id),
  };
};
