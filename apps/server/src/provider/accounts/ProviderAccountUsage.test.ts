// oxlint-disable effecttsgo/global-date, effecttsgo/global-date-in-effect, effecttsgo/global-error-in-effect-failure -- fork: real filesystem/CLI fixtures use native I/O, wall-clock timestamps and injected failures.
// fork: provider accounts
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { ProviderAccountId } from "@t3tools/contracts/providerAccounts";
import { describe, expect, it } from "@effect/vitest";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { vi } from "vite-plus/test";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { CodexAppServerRequestError } from "effect-codex-app-server/errors";
import {
  makeAccountUsageCache,
  probeAccountUsage,
  type AccountUsage,
} from "./ProviderAccountUsage.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const id = ProviderAccountId.make("usage-account");
const minute = 60_000;
const good: AccountUsage = {
  checkedAt: "1970-01-01T00:00:00.000Z",
  status: "ready",
  email: "account@example.test",
  usage: { checkedAt: "1970-01-01T00:00:00.000Z", windows: [] },
};
const refresh = { id, active: false, force: true } as const;

const measuredNow = Effect.gen(function* () {
  const checkedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
  return { ...good, checkedAt, usage: { checkedAt, windows: [] } } satisfies AccountUsage;
});

describe("provider account usage admission", () => {
  it.effect("never probes active accounts, even forced", () =>
    Effect.gen(function* () {
      let calls = 0;
      const cache = makeAccountUsageCache({
        probe: () =>
          Effect.sync(() => {
            calls++;
            return good;
          }),
      });
      expect(yield* cache.refresh({ ...refresh, active: true, previous: good })).toEqual(good);
      expect(calls).toBe(0);
    }),
  );

  // S3: only a call that produced a new successful measurement reports it as measured.
  it.effect("reports whether a refresh measured anything", () =>
    Effect.gen(function* () {
      let fail = false;
      const cache = makeAccountUsageCache({
        probe: () => (fail ? Effect.fail(new Error("probe failed")) : measuredNow),
      });
      expect((yield* cache.refreshMeasured(refresh)).measured).toBe(true);
      // Inside the 60s floor the gate returns the retained numbers without probing.
      const gated = yield* cache.refreshMeasured(refresh);
      expect(gated.measured).toBe(false);
      expect(gated.usage).toMatchObject({ status: "ready" });
      yield* TestClock.adjust(minute);
      fail = true;
      expect((yield* cache.refreshMeasured(refresh)).measured).toBe(false);
    }),
  );

  it.effect("enforces a 60-second forced floor, then permits manual refresh", () =>
    Effect.gen(function* () {
      let calls = 0;
      const cache = makeAccountUsageCache({
        probe: () => measuredNow.pipe(Effect.tap(() => Effect.sync(() => calls++))),
      });
      const first = yield* cache.refresh(refresh);
      expect(first).toMatchObject({
        lastAttemptAt: 0,
        nextAllowedAt: minute,
        consecutiveFailures: 0,
      });
      yield* TestClock.adjust(59_999);
      expect(yield* cache.refresh(refresh)).toEqual(first);
      expect(calls).toBe(1);
      yield* TestClock.adjust(1);
      yield* cache.refresh(refresh);
      expect(calls).toBe(2);
    }),
  );

  it.effect(
    "keeps inactive usage fresh for 30 minutes but lets a manual refresh through after 60s",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const cache = makeAccountUsageCache({
          probe: () => measuredNow.pipe(Effect.tap(() => Effect.sync(() => calls++))),
        });
        yield* cache.refresh({ id, active: false, previous: good });
        expect(calls).toBe(0);
        yield* TestClock.adjust(29 * minute);
        yield* cache.refresh({ id, active: false });
        expect(calls).toBe(0);
        yield* TestClock.adjust(minute);
        const value = yield* cache.refresh({ id, active: false });
        expect(calls).toBe(1);
        expect(value?.nextAllowedAt).toBe(31 * minute);
        yield* TestClock.adjust(minute - 1);
        yield* cache.refresh(refresh);
        expect(calls).toBe(1);
        yield* TestClock.adjust(1);
        yield* cache.refresh({ id, active: false });
        expect(calls).toBe(1);
        yield* cache.refresh(refresh);
        expect(calls).toBe(2);
      }),
  );

  it.effect("ignores a legacy five-minute floor persisted after a successful check", () =>
    Effect.gen(function* () {
      let calls = 0;
      const cache = makeAccountUsageCache({
        probe: () => measuredNow.pipe(Effect.tap(() => Effect.sync(() => calls++))),
      });
      const legacy: AccountUsage = {
        ...good,
        lastAttemptAt: 0,
        consecutiveFailures: 0,
        nextAllowedAt: 5 * minute,
      };
      yield* TestClock.adjust(minute);
      yield* cache.refresh({ id, active: false, previous: legacy });
      expect(calls).toBe(0);
      yield* cache.refresh({ ...refresh, previous: legacy });
      expect(calls).toBe(1);
    }),
  );

  it.effect("treats a window that reset after the measurement as stale within the TTL", () =>
    Effect.gen(function* () {
      let calls = 0;
      const cache = makeAccountUsageCache({
        probe: () => measuredNow.pipe(Effect.tap(() => Effect.sync(() => calls++))),
      });
      const withReset = (resetsAt: string): AccountUsage => ({
        ...good,
        usage: {
          checkedAt: good.checkedAt,
          windows: [{ id: "session", label: "5h", kind: "session", usedPercent: 100, resetsAt }],
        },
      });
      yield* TestClock.adjust(2 * minute);
      // Reset one minute after the measurement: numbers are stale although only 2 minutes old.
      yield* cache.refresh({ id, active: false, previous: withReset("1970-01-01T00:01:00.000Z") });
      expect(calls).toBe(1);
      // A reset already past when measured is what the provider reported; the TTL still applies.
      const other = ProviderAccountId.make("reported-reset");
      yield* cache.refresh({
        id: other,
        active: false,
        previous: { ...withReset("1969-12-31T23:00:00.000Z") },
      });
      expect(calls).toBe(1);
    }),
  );

  // Six healthy accounts, the dialog asking for one account every minute for 30 minutes.
  it.effect("thirty minutes of automatic refreshes probe six healthy accounts once each", () =>
    Effect.gen(function* () {
      let calls = 0;
      const cache = makeAccountUsageCache({
        probe: () => measuredNow.pipe(Effect.tap(() => Effect.sync(() => calls++))),
      });
      const ids = Array.from({ length: 6 }, (_, n) => ProviderAccountId.make(`healthy-${n}`));
      // Last measured 25 to 50 minutes ago, before the dialog opened.
      yield* TestClock.adjust(60 * minute);
      const previous = (n: number): AccountUsage => {
        const checkedAt = new Date((35 - 5 * n) * minute).toISOString();
        return { ...good, checkedAt, usage: { checkedAt, windows: [] } };
      };
      for (let tick = 0; tick < 30; tick++) {
        for (const [n, accountId] of ids.entries())
          yield* cache.refresh({ id: accountId, active: false, previous: previous(n) });
        yield* TestClock.adjust(minute);
      }
      expect(calls).toBe(6);
    }),
  );

  it.effect("a window reset triggers exactly one probe for that account", () =>
    Effect.gen(function* () {
      let calls = 0;
      const cache = makeAccountUsageCache({
        probe: () => measuredNow.pipe(Effect.tap(() => Effect.sync(() => calls++))),
      });
      const resetsAt = new Date(10 * minute).toISOString();
      const measured: AccountUsage = {
        ...good,
        usage: {
          checkedAt: good.checkedAt,
          windows: [{ id: "five_hour", label: "5h", kind: "session", usedPercent: 90, resetsAt }],
        },
      };
      for (let tick = 0; tick < 20; tick++) {
        yield* cache.refresh({ id, active: false, previous: measured });
        yield* TestClock.adjust(minute);
      }
      expect(calls).toBe(1);
    }),
  );

  it.effect("keeps account backoff and one shared budget across active and inactive checks", () =>
    Effect.gen(function* () {
      let calls = 0;
      const cache = makeAccountUsageCache({
        allowActive: true,
        probe: () =>
          Effect.sync(() => {
            calls++;
          }).pipe(Effect.andThen(Effect.fail(new Error("429")))),
      });
      yield* cache.refresh({ id, active: false, force: true });
      yield* cache.refresh({ id, active: true, force: true });
      expect(calls).toBe(1);
      for (let index = 1; index < 5; index++)
        yield* cache.refresh({
          id: ProviderAccountId.make(`mixed-${index}`),
          active: index % 2 === 0,
          force: true,
        });
      expect(calls).toBe(4);
      expect(cache.nextAllowedAt(id, 0)).toBe(15 * minute);
    }),
  );

  it.effect("honors Retry-After longer than the exponential backoff cap", () =>
    Effect.gen(function* () {
      const cache = makeAccountUsageCache({
        probe: () => Effect.fail(new Error("429 Retry-After: 10800")),
      });
      const blocked = yield* cache.refresh(refresh);
      expect(blocked?.nextAllowedAt).toBe(180 * minute);
      expect(cache.canProbe(id, 120 * minute, blocked, true)).toBe(false);
    }),
  );

  it.effect("a verified new measurement clears failure backoff but retains the manual floor", () =>
    Effect.gen(function* () {
      const cache = makeAccountUsageCache({
        allowActive: true,
        probe: () => Effect.fail(new Error("429")),
      });
      const blocked = yield* cache.refresh(refresh);
      cache.observeMeasurement(id, good, blocked);
      expect(cache.get(id)?.lastFailureKind).toBeUndefined();
      expect(cache.nextAllowedAt(id, 0, blocked, true)).toBe(minute);
    }),
  );

  it.effect.each([
    [
      "SDK wrapped 429",
      { _tag: "UnknownError", cause: new Error("Failed to fetch usage: 429 Too Many Requests") },
    ],
    ["SDK rate limit text", new Error("Usage request failed: rate limit exceeded")],
    [
      "Codex JSON-RPC",
      CodexAppServerRequestError.fromProtocolError(
        { code: -32000, message: "too many requests" },
        "account/rateLimits/read",
        "1",
      ),
    ],
  ] as const)("%s: 15m then 30m backoff, retained good data, reset on success", ([_label, error]) =>
    Effect.gen(function* () {
      let calls = 0;
      const cache = makeAccountUsageCache({
        probe: () => Effect.suspend(() => (++calls < 3 ? Effect.fail(error) : measuredNow)),
      });
      const first = yield* cache.refresh({ ...refresh, previous: good });
      expect(first).toMatchObject({
        checkedAt: good.checkedAt,
        lastAttemptAt: 0,
        consecutiveFailures: 1,
        nextAllowedAt: 15 * minute,
        lastFailureKind: "rateLimited",
      });
      expect(first?.usage?.checkedAt).toBe(good.checkedAt);
      expect(JSON.stringify(first)).not.toContain("Too Many Requests");
      expect(cache.canProbe(id, 14 * minute, first)).toBe(false);
      expect(cache.nextAllowedAt(id, 14 * minute, first)).toBe(15 * minute);
      yield* TestClock.adjust(15 * minute - 1);
      yield* cache.refresh(refresh);
      expect(calls).toBe(1);
      yield* TestClock.adjust(1);
      const second = yield* cache.refresh(refresh);
      expect(second).toMatchObject({ consecutiveFailures: 2, nextAllowedAt: 45 * minute });
      yield* TestClock.adjust(30 * minute);
      const success = yield* cache.refresh(refresh);
      expect(success).toMatchObject({ consecutiveFailures: 0, nextAllowedAt: 46 * minute });
      expect(success?.lastFailureKind).toBeUndefined();
      expect(success?.usage?.unavailable).toBeUndefined();
      expect(calls).toBe(3);
    }),
  );

  it.effect.each([false, true])("caps exponential backoff with rate-limited=%s", (rateLimited) =>
    Effect.gen(function* () {
      const cache = makeAccountUsageCache({
        probe: () => Effect.fail(new Error(rateLimited ? "429" : "failed")),
      });
      let at = 0;
      for (let n = 1; n <= 6; n++) {
        const value = yield* cache.refresh(refresh);
        const delay =
          Math.min(rateLimited ? 120 : 60, (rateLimited ? 15 : 5) * 2 ** (n - 1)) * minute;
        expect(value).toMatchObject({
          lastAttemptAt: at,
          consecutiveFailures: n,
          nextAllowedAt: at + delay,
          lastFailureKind: rateLimited ? "rateLimited" : "failed",
        });
        yield* TestClock.adjust(delay);
        at += delay;
      }
    }),
  );

  it.effect.each([
    [
      "header seconds",
      { status: 429, headers: new Headers({ "retry-after": "1800" }) },
      30 * minute,
    ],
    [
      "header date",
      { status: 429, headers: { "retry-after": "Thu, 01 Jan 1970 00:40:00 GMT" } },
      40 * minute,
    ],
    [
      "Codex reset seconds",
      CodexAppServerRequestError.fromProtocolError(
        { code: 429, message: "rate limited", data: { reset_seconds: 2700 } },
        "account/rateLimits/read",
        "2",
      ),
      45 * minute,
    ],
    ["SDK message", new Error("429 Usage fetch failed. Retry-After: 1800 seconds"), 30 * minute],
    ["explicit retry-after", { status: 429, retryAfterSeconds: 10_000 }, 10_000 * 1_000],
  ] as const)("honors %s", ([_label, error, delay]) =>
    Effect.gen(function* () {
      const cache = makeAccountUsageCache({ probe: () => Effect.fail(error) });
      expect((yield* cache.refresh(refresh))?.nextAllowedAt).toBe(delay);
    }),
  );

  it.effect(
    "skips excess requests without queueing and releases the rolling budget at exact expiry",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const cache = makeAccountUsageCache({
          probe: () => measuredNow.pipe(Effect.tap(() => Effect.sync(() => calls++))),
        });
        for (let n = 0; n < 4; n++) {
          yield* cache.refresh({ ...refresh, id: ProviderAccountId.make(`budget-${n}`) });
          yield* TestClock.adjust(minute / 2);
        }
        yield* TestClock.adjust(minute);
        expect(calls).toBe(4);
        expect(cache.recentProbeCount(3 * minute)).toBe(4);
        expect(cache.canProbe(id, 3 * minute)).toBe(false);
        expect(cache.nextAllowedAt(id, 3 * minute)).toBe(5 * minute);
        expect(yield* cache.refresh({ ...refresh, previous: good })).toEqual(good);
        expect(
          yield* cache.refresh({ ...refresh, id: ProviderAccountId.make("empty") }),
        ).toBeUndefined();
        yield* TestClock.adjust(2 * minute - 1);
        yield* cache.refresh(refresh);
        expect(calls).toBe(4);
        yield* TestClock.adjust(1);
        expect(calls).toBe(4); // Skipped work is not queued for later.
        expect(cache.canProbe(id, 5 * minute, undefined, true)).toBe(true);
        yield* cache.refresh(refresh);
        expect(calls).toBe(5);
        expect(cache.nextAllowedAt(ProviderAccountId.make("other"), 5 * minute)).toBe(5.5 * minute);
      }),
  );

  it.effect("reserves the budget before permits and runs at most two probes concurrently", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let calls = 0;
      let running = 0;
      let maximum = 0;
      const cache = makeAccountUsageCache({
        probe: () =>
          Effect.gen(function* () {
            calls++;
            maximum = Math.max(maximum, ++running);
            if (calls === 2) yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(finish);
            running--;
            return good;
          }),
      });
      const fibers = [];
      for (let n = 0; n < 4; n++)
        fibers.push(
          yield* cache
            .refresh({ ...refresh, id: ProviderAccountId.make(`pending-${n}`) })
            .pipe(Effect.forkChild),
        );
      yield* Deferred.await(started);
      yield* Effect.yieldNow;
      expect(yield* cache.refresh(refresh)).toBeUndefined();
      expect(calls).toBe(2);
      yield* Deferred.succeed(finish, undefined);
      for (const fiber of fibers) yield* Fiber.join(fiber);
      expect(calls).toBe(4);
      expect(maximum).toBe(2);
    }),
  );

  it.effect("allows a metadata-only login snapshot to fetch its first usage", () =>
    Effect.gen(function* () {
      let calls = 0;
      const cache = makeAccountUsageCache({
        probe: () => measuredNow.pipe(Effect.tap(() => Effect.sync(() => calls++))),
      });
      const previous: AccountUsage = {
        checkedAt: good.checkedAt,
        status: "ready",
        email: good.email,
      };
      expect(cache.canProbe(id, 0, previous)).toBe(true);
      yield* cache.refresh({ id, active: false, previous });
      expect(calls).toBe(1);
    }),
  );

  it.effect(
    "restores persisted failure metadata on a fresh cache, including the failure count",
    () =>
      Effect.gen(function* () {
        const firstCache = makeAccountUsageCache({ probe: () => Effect.fail(new Error("429")) });
        const persisted = yield* firstCache.refresh({ ...refresh, previous: good });
        let calls = 0;
        const restarted = makeAccountUsageCache({
          probe: () =>
            Effect.suspend(() => {
              calls++;
              return Effect.fail(new Error("429"));
            }),
        });
        expect(restarted.canProbe(id, 0, persisted)).toBe(false);
        expect(restarted.nextAllowedAt(id, 0, persisted)).toBe(15 * minute);
        yield* restarted.refresh({ ...refresh, previous: persisted! });
        expect(calls).toBe(0);
        yield* TestClock.adjust(15 * minute);
        expect(yield* restarted.refresh({ ...refresh, previous: persisted! })).toMatchObject({
          consecutiveFailures: 2,
          nextAllowedAt: 45 * minute,
        });
        expect(calls).toBe(1);
      }),
  );

  it.effect.each(["cache", "registry"] as const)(
    "keeps newer %s measurements without dropping the last failed attempt",
    (newerSource) =>
      Effect.gen(function* () {
        const newer = {
          ...good,
          checkedAt: new Date(minute).toISOString(),
          email: "newer@example.test",
          usage: { checkedAt: new Date(minute).toISOString(), windows: [] },
        };
        let calls = 0;
        const cache = makeAccountUsageCache({
          probe: () =>
            Effect.suspend(() =>
              ++calls === 1
                ? Effect.succeed(newerSource === "cache" ? newer : good)
                : Effect.fail(new Error("failed")),
            ),
        });
        yield* TestClock.adjust(minute);
        yield* cache.refresh(refresh);
        const previous = newerSource === "registry" ? newer : good;
        expect(yield* cache.refresh({ id, active: false, previous })).toMatchObject({
          checkedAt: newer.checkedAt,
          email: newer.email,
        });
        yield* TestClock.adjust(30 * minute);
        const failed = yield* cache.refresh({ id, active: false, previous });
        expect(failed).toMatchObject({
          checkedAt: newer.checkedAt,
          email: newer.email,
          lastAttemptAt: 31 * minute,
          nextAllowedAt: 36 * minute,
        });
        expect(yield* cache.refresh({ ...refresh, previous: newer })).toEqual(failed);
        expect(cache.canProbe(id, 31 * minute, newer)).toBe(false);
        expect(calls).toBe(2);
      }),
  );

  it.effect(
    "shares concurrent probes, preserves good values, and does not leak private errors",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        let calls = 0;
        const cache = makeAccountUsageCache({
          probe: () =>
            Effect.gen(function* () {
              calls++;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(finish);
              return yield* Effect.fail(new Error("private process output"));
            }),
        });
        const first = yield* cache.refresh({ ...refresh, previous: good }).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        expect(cache.canProbe(id, 0)).toBe(false);
        expect(cache.nextAllowedAt(id, 0, undefined, true)).toBe(5 * minute);
        const second = yield* cache.refresh({ ...refresh, previous: good }).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(finish, undefined);
        const a = yield* Fiber.join(first);
        expect(yield* Fiber.join(second)).toEqual(a);
        expect(calls).toBe(1);
        expect(a?.usage?.checkedAt).toBe(good.checkedAt);
        expect(a?.email).toBe(good.email);
        expect(JSON.stringify(a)).not.toContain("private process output");
      }),
  );

  it.effect("treats a probeFailed measurement as failure rather than resetting backoff", () =>
    Effect.gen(function* () {
      const cache = makeAccountUsageCache({
        probe: () =>
          Effect.succeed({
            ...good,
            usage: {
              ...good.usage!,
              unavailable: { reason: "probeFailed", message: "rate limit exceeded" },
            },
          }),
      });
      expect(yield* cache.refresh(refresh)).toMatchObject({
        consecutiveFailures: 1,
        lastFailureKind: "rateLimited",
        nextAllowedAt: 15 * minute,
      });
    }),
  );

  it.effect("keeps backoff when a newer live registry measurement replaces stale cached bars", () =>
    Effect.gen(function* () {
      let calls = 0;
      const cache = makeAccountUsageCache({
        probe: () =>
          Effect.suspend(() => {
            calls++;
            return Effect.fail(new Error("429"));
          }),
      });
      yield* cache.refresh({ ...refresh, previous: good });
      yield* TestClock.adjust(minute);
      const newer = yield* measuredNow;
      expect(yield* cache.refresh({ ...refresh, previous: newer })).toMatchObject({
        checkedAt: newer.checkedAt,
        usage: newer.usage,
        lastAttemptAt: 0,
        consecutiveFailures: 1,
        nextAllowedAt: 15 * minute,
        lastFailureKind: "rateLimited",
      });
      expect(cache.nextAllowedAt(id, minute, newer)).toBe(15 * minute);
      expect(calls).toBe(1);
    }),
  );

  it.effect(
    "times out once, starts failure backoff at completion, and releases the pending probe",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        let calls = 0;
        const cache = makeAccountUsageCache({
          probe: () =>
            Effect.gen(function* () {
              calls++;
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never;
            }),
        });
        const fiber = yield* cache.refresh(refresh).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust(20_000);
        const failed = yield* Fiber.join(fiber);
        expect(failed).toMatchObject({
          lastAttemptAt: 0,
          lastFailureKind: "failed",
          consecutiveFailures: 1,
          nextAllowedAt: 20_000 + 5 * minute,
        });
        yield* cache.refresh(refresh);
        expect(calls).toBe(1);
        expect(cache.canProbe(id, 20_000 + 5 * minute)).toBe(true);
      }),
  );

  it.effect.each([
    { name: "rate limit", managedMcpConfig: false, limited: true },
    { name: "rate limit with managed MCP", managedMcpConfig: true, limited: true },
    { name: "verified Ultra", managedMcpConfig: false, expected: "none" },
    { name: "custom endpoint", managedMcpConfig: false, baseUrl: "https://proxy.example.test" },
    { name: "third-party backend", managedMcpConfig: false, apiProvider: "bedrock" },
    { name: "API key", managedMcpConfig: false, tokenSource: "apiKey" },
  ])(
    "keeps account usage provenance through the SDK: $name",
    ({ managedMcpConfig, limited, expected, baseUrl, apiProvider, tokenSource }) =>
      Effect.gen(function* () {
        const abort = vi.fn();
        const query = vi.mocked(ClaudeSdk.query);
        query.mockImplementationOnce((input) => {
          expect(input.options?.strictMcpConfig).toBe(managedMcpConfig ? undefined : true);
          input.options?.abortController?.signal.addEventListener("abort", abort);
          return {
            initializationResult: async () => ({
              account: {
                email: good.email,
                tokenSource: tokenSource ?? "oauth",
                subscriptionType: "max",
                ...(apiProvider ? { apiProvider } : {}),
              },
            }),
            usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (
              options: Parameters<
                ReturnType<
                  typeof ClaudeSdk.query
                >["usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET"]
              >[0],
            ) => {
              expect(options).toEqual({ skipBehaviors: true });
              if (limited)
                throw new Error("Failed to fetch usage: 429 Too Many Requests; Retry-After: 1800");
              return {
                subscription_type: "ultra",
                rate_limits_available: true,
                rate_limits: {
                  five_hour: null,
                  seven_day: { utilization: 25, resets_at: "1970-01-07T00:00:00.000Z" },
                },
              };
            },
          } as unknown as ReturnType<typeof ClaudeSdk.query>;
        });
        const cache = makeAccountUsageCache({
          probe: () =>
            probeAccountUsage({
              driver: "claudeAgent",
              settings: decodeClaudeSettings({}),
              homePath: "",
              environment: baseUrl ? { ANTHROPIC_BASE_URL: baseUrl } : {},
              cwd: "/tmp",
            }),
        });
        const result = yield* cache.refresh({ ...refresh, previous: good });
        if (limited)
          expect(result).toMatchObject({
            consecutiveFailures: 1,
            lastFailureKind: "rateLimited",
            nextAllowedAt: 30 * minute,
            checkedAt: good.checkedAt,
          });
        else {
          expect(result?.usage?.sessionLimit).toBe(expected);
          expect(result?.usage?.windows[0]?.id).toBe("seven_day");
          if (expected) expect(result?.plan).toBe("Claude Ultra Subscription");
        }
        expect(abort).toHaveBeenCalledOnce();
      }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({ exists: () => Effect.succeed(managedMcpConfig) }),
        ),
        Effect.provideService(HostProcess.HomeDirectory, "/tmp/2code-account-usage-fixture"),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(NodeServices.layer),
      ),
  );
});
