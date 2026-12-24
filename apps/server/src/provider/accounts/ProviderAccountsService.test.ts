// oxlint-disable effecttsgo/global-date, effecttsgo/global-date-in-effect, effecttsgo/global-error-in-effect-failure, effecttsgo/node-builtin-import -- fork: real filesystem/CLI fixtures use native I/O, wall-clock timestamps and injected failures.
// fork: provider accounts
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { OrchestrationV2ThreadShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import {
  ProviderAccountId,
  type ProviderAccountsSnapshot,
} from "@t3tools/contracts/providerAccounts";
import { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import {
  ProviderInstanceId,
  ProviderDriverKind,
  type ProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
import { ServerProvider } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import * as ServerConfig from "../../config.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ProviderSessionManagerV2 } from "../../orchestration-v2/ProviderSessionManager.ts";
import { accountThreadShell } from "./accountTestFixtures.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ProviderRegistryMock from "../testUtils/providerRegistryMock.ts";
import { ProviderInstanceRegistry } from "../ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../ProviderRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderAccountLogin, type ProviderAccountLoginOptions } from "./ProviderAccountLogin.ts";
import { createProviderAccountRegistry } from "./ProviderAccountRegistry.ts";
import {
  ACTIVITY_KEEP,
  ACTIVITY_REWRITE_AT,
  createProviderAccountActivityLog,
} from "./ProviderAccountActivityLog.ts";
import { switchClaudeCredentials } from "./ClaudeCredentialSwitch.ts";
import {
  claudeTerminalLogoutMessage,
  claudeTerminalSignedOutMessage,
  inactiveClaudeProbeEnvironment,
  ProviderAccountsService,
} from "./ProviderAccountsService.ts";
import { makeProviderAccountsRpcHandlers } from "./providerAccountsRpcHandlers.ts";
import type { AccountUsage, probeAccountUsage } from "./ProviderAccountUsage.ts";
import type { ClaudeWindowPrimeLaunch, runClaudeWindowPrime } from "./ClaudeWindowPrime.ts";

// Fail closed before any account fixture can mutate a path outside its temporary root.
const fixture = vi.hoisted(() => ({ root: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const path = await import("node:path");
  const guard = (value: unknown) => {
    if (typeof value !== "string" || !fixture.root)
      throw new Error("Account fixture has no safe path");
    const relative = path.relative(fixture.root, path.resolve(value));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error("Account fixture tried to write outside its temporary root");
    }
  };
  const guarded =
    <A extends unknown[], R>(operation: (...args: A) => R, indexes = [0]) =>
    (...args: A): R => {
      for (const index of indexes) guard(args[index]);
      return operation(...args);
    };
  return {
    ...actual,
    writeFile: guarded(actual.writeFile),
    appendFile: guarded(actual.appendFile),
    mkdir: guarded(actual.mkdir),
    rename: guarded(actual.rename, [0, 1]),
    copyFile: guarded(actual.copyFile, [1]),
    rm: guarded(actual.rm),
    rmdir: guarded(actual.rmdir),
    unlink: guarded(actual.unlink),
    chmod: guarded(actual.chmod),
    utimes: guarded(actual.utimes),
    open: guarded(actual.open),
  };
});

// The service fixture seeds credential files; never use the host's macOS Keychain.
vi.mock("./ClaudeCredentialSwitch.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ClaudeCredentialSwitch.ts")>();
  const guard = (input: { activeHome: string; activeConfigPath: string }) => {
    for (const value of [input.activeHome, input.activeConfigPath]) {
      const relative = NodePath.relative(fixture.root, value);
      if (
        !fixture.root ||
        relative === ".." ||
        relative.startsWith(`..${NodePath.sep}`) ||
        NodePath.isAbsolute(relative)
      ) {
        throw new Error("Account fixture credential path escaped its temporary root");
      }
    }
  };
  return {
    ...actual,
    switchClaudeCredentials: (
      input: Parameters<typeof actual.switchClaudeCredentials>[0],
      deps: Parameters<typeof actual.switchClaudeCredentials>[1] = {},
    ) => {
      guard(input);
      return actual.switchClaudeCredentials(input, {
        credentials: actual.claudeFileCredentialAdapter,
        ...deps,
      });
    },
    recoverClaudeCredentialSwitch: (
      input: Parameters<typeof actual.recoverClaudeCredentialSwitch>[0],
      deps: Parameters<typeof actual.recoverClaudeCredentialSwitch>[1] = {},
    ) => {
      guard(input);
      return actual.recoverClaudeCredentialSwitch(input, {
        credentials: actual.claudeFileCredentialAdapter,
        ...deps,
      });
    },
  };
});

type Probe = typeof probeAccountUsage;
const idleProbe = () => Effect.never;

const antigravityId = ProviderInstanceId.make("antigravity");
const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");
const checkedAt = "2026-09-23T12:00:00.000Z";
const decodeAuthState = Schema.decodeSync(ProviderAuthState);
const decodeProvider = Schema.decodeUnknownSync(ServerProvider);
const provider = decodeProvider({
  instanceId: "codex",
  driver: "codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", email: "default@example.test", label: "Default plan" },
  checkedAt,
  models: [],
  usageLimits: { checkedAt, windows: [] },
});
const decodeShell = Schema.decodeUnknownSync(OrchestrationV2ThreadShellSnapshot);
const shell = decodeShell({
  schemaVersion: 2,
  archivedThreads: [],
  snapshotSequence: 0,
  updatedAt: checkedAt,
  projects: [],
  threads: [],
});

describe("ProviderAccountsService", () => {
  let root: string;
  let seeded: { id: ProviderAccountId; homePath: string } | undefined;
  beforeEach(async () => {
    seeded = undefined;
    root = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "provider-account-service-")),
    );
    fixture.root = root;
  });
  afterEach(async () => {
    await NodeFSP.rm(root, { recursive: true, force: true });
  });

  it("rejects fixture writes outside the temporary root before opening a file", () => {
    expect(() =>
      NodeFSP.writeFile(NodePath.join(root, "..", "account-fixture-escape"), "fixture"),
    ).toThrow("outside its temporary root");
  });

  function run<A, E>(
    program: Effect.Effect<
      A,
      E,
      | ProviderAccountsService
      | ServerConfig.ServerConfig
      | ServerSettings.ServerSettingsService
      | Scope.Scope
    >,
    seed: boolean | "low" = false,
    options: {
      login?: Parameters<typeof ProviderAccountsService.layerWithLogin>[0];
      before?: () => Promise<void>;
      claudeHomePath?: string;
      managedCodex?: boolean;
      pending?: boolean;
      backoff?: boolean;
      runningClaude?: boolean;
      runningAntigravity?: () => boolean;
      googleProfiles?: ProviderInstance["accountProfiles"];
      environment?: ProviderInstanceEnvironment;
      hostEnvironment?: NodeJS.ProcessEnv;
      managedPolicy?: ManagedPolicySummary;
      secretValues?: ReadonlyArray<string | undefined>;
      probe?: Probe;
      runPrime?: typeof runClaudeWindowPrime;
      refreshInstance?: ProviderRegistry["Service"]["refreshInstance"];
      providers?: ReadonlyArray<ServerProvider>;
      /** Overrides the static provider registry, e.g. with a live Claude snapshot. */
      providerRegistry?: Effect.Effect<Partial<ProviderRegistry["Service"]>>;
      invalidateClaudeCaches?: Effect.Effect<void>;
    } = {},
  ) {
    const snapshots = [provider, ...(options.providers ?? [])];
    const providerLayer =
      options.refreshInstance || options.providerRegistry
        ? Layer.effect(
            ProviderRegistry,
            Effect.gen(function* () {
              const base = yield* ProviderRegistry;
              return ProviderRegistry.of({
                ...base,
                ...(options.refreshInstance ? { refreshInstance: options.refreshInstance } : {}),
                ...(options.providerRegistry ? yield* options.providerRegistry : {}),
              });
            }),
          ).pipe(Layer.provide(ProviderRegistryMock.layer(snapshots)))
        : ProviderRegistryMock.layer(snapshots);
    const dependencies = Layer.mergeAll(
      Layer.succeed(SecretResolver.SecretResolver, {
        read: () => Effect.succeed(options.secretValues ?? []),
        label: Effect.succeed,
        invalidate: () => Effect.void,
      }),
      ServerConfig.layerTest(root, NodePath.join(root, "state")),
      ServerSettings.layerTest(
        {
          providerInstances: {
            [claudeId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              config: { homePath: options.claudeHomePath ?? NodePath.join(root, "claude") },
              ...(options.claudeHomePath === undefined
                ? {}
                : {
                    environment: [
                      {
                        name: "CLAUDE_CONFIG_DIR",
                        value: NodePath.join(root, "claude"),
                        sensitive: false,
                      },
                    ],
                  }),
            },
            ...(options.googleProfiles
              ? {
                  [antigravityId]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    config: { binaryPath: "never-spawn-this-agy" },
                  },
                }
              : {}),
            [codexId]: {
              driver: ProviderDriverKind.make("codex"),
              displayName: "Keep this instance name",
              config: {
                homePath: NodePath.join(root, "codex"),
                binaryPath: "never-spawn-this-cli",
                ...(options.managedCodex ? { setupMode: "managed" } : {}),
              },
              environment: options.environment ?? [
                { name: "OPENAI_API_KEY", value: "private-value", sensitive: true },
              ],
            },
          },
        },
        options.managedPolicy,
      ),
      providerLayer,
      Layer.mock(ThreadManagementService)({ streamDomainEvents: Stream.empty }),
      Layer.mock(ProviderSessionManagerV2)({ closeInstance: () => Effect.void }),
      Layer.mock(ProjectionStoreV2)({
        getShellSnapshot: () =>
          Effect.succeed(
            !options.runningClaude && !options.runningAntigravity?.()
              ? shell
              : decodeShell({
                  ...shell,
                  threads: [accountThreadShell(options.runningClaude ? claudeId : antigravityId)],
                }),
          ),
      }),
    );
    const instanceLayer = Layer.effect(
      ProviderInstanceRegistry,
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const bus = yield* PubSub.unbounded<void>();
        const instances = new Map<string, ProviderInstance>();
        return ProviderInstanceRegistry.of({
          getInstance: (instanceId) =>
            settings.getSettings.pipe(
              Effect.orDie,
              Effect.map((current) => {
                const key = `${instanceId}:${JSON.stringify(current)}`;
                let instance = instances.get(key);
                if (!instance) {
                  instance = {
                    instanceId,
                    driverKind: ProviderDriverKind.make(instanceId),
                    ...(instanceId === antigravityId && options.googleProfiles
                      ? { accountProfiles: options.googleProfiles }
                      : {}),
                    displayName: undefined,
                    enabled: true,
                    ...(instanceId === claudeId && options.invalidateClaudeCaches
                      ? { invalidateCaches: options.invalidateClaudeCaches }
                      : {}),
                    continuationIdentity: {
                      driverKind: ProviderDriverKind.make("codex"),
                      continuationKey: "test",
                    },
                    get snapshot(): never {
                      throw new Error("Unused snapshot");
                    },
                    get orchestrationAdapter(): never {
                      throw new Error("Unused adapter");
                    },
                    get textGeneration(): never {
                      throw new Error("Unused text generation");
                    },
                  };
                  instances.set(key, instance);
                }
                return instance;
              }),
            ),
          subscribeChanges: PubSub.subscribe(bus),
          streamChanges: Stream.fromPubSub(bus),
          listInstances: Effect.succeed([]),
          listUnavailable: Effect.succeed([]),
        });
      }),
    );
    return Effect.gen(function* () {
      if (options.before) yield* Effect.promise(options.before);
      if (seed) seeded = yield* seedManaged(seed === "low", options.pending, options.backoff);
      return yield* program.pipe(
        Effect.provide(
          options.login || options.probe
            ? ProviderAccountsService.layerWithLogin(
                options.login ?? ((loginOptions) => new ProviderAccountLogin(loginOptions)),
                // Completed logins probe in the background; never spawn a real CLI for it.
                options.probe ?? (idleProbe as unknown as Probe),
                options.runPrime,
              )
            : ProviderAccountsService.layer,
        ),
      );
    }).pipe(
      Effect.provide(instanceLayer.pipe(Layer.provideMerge(dependencies))),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.HomeDirectory, NodePath.join(root, "host-home")),
      Effect.provideService(HostProcess.Environment, {
        ...options.hostEnvironment,
        HOME: NodePath.join(root, "host-home"),
      }),
    );
  }

  async function seedGoogleAccount() {
    const registry = await createProviderAccountRegistry({
      stateDir: NodePath.join(root, "state/userdata"),
    });
    const account = await registry.createManaged({
      driver: "antigravity",
      label: "Work",
      sharedHomePath: root,
    });
    await registry.update(account.id, { status: "ready" });
    seeded = { id: ProviderAccountId.make(account.id), homePath: account.homePath };
  }

  it.effect(
    "exposes personal Google accounts only to compatible clients and isolates profile usage across switches",
    () => {
      let running = true;
      let hasPrivateCredential = true;
      let usageAllowed = true;
      const profiles: string[] = [];
      const group = (snapshot: ProviderAccountsSnapshot) =>
        snapshot.groups.find((entry) => entry.driver === "antigravity")!;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const settings = yield* ServerSettings.ServerSettingsService;
          const handlers = makeProviderAccountsRpcHandlers({
            providerAccounts: service,
            currentSessionId: "owner",
          });
          expect(group(yield* handlers[WS_METHODS.providerAccountsList]({}))).toBeUndefined();
          const initial = group(
            yield* handlers[WS_METHODS.providerAccountsList]({ includeAntigravity: true }),
          );
          expect(initial.switchMode).toBe("restart");
          const original = initial.accounts.find((entry) => entry.active)!;
          expect(original.email).toBe("native@example.test");
          const managed = initial.accounts.find((entry) => entry.kind === "managed")!;
          const refresh = () =>
            service.refreshUsage({ accountIds: [original.id, managed.id], force: true });
          const measured = group(yield* refresh());
          expect(
            measured.accounts.find((a) => a.id === original.id)?.usage?.windows[0]?.usedPercent,
          ).toBe(17);
          expect(
            measured.accounts.find((a) => a.id === managed.id)?.usage?.windows[0]?.usedPercent,
          ).toBe(82);
          expect(profiles).toHaveLength(2);
          expect(profiles).toContain(seeded!.homePath);
          expect(
            profiles.some((path) =>
              path.startsWith(
                NodePath.join(root, "state/userdata/providers/antigravity") + NodePath.sep,
              ),
            ),
          ).toBe(true);
          yield* refresh();
          expect(profiles).toHaveLength(2);
          // An upgrade from a keychain-only saved login can leave both its ready flag and usage cached.
          hasPrivateCredential = false;
          const missing = group(yield* service.list()).accounts.find((a) => a.id === managed.id);
          expect(missing?.status).toBe("signedOut");
          expect(missing?.usage).toBeUndefined();
          expect(
            yield* service
              .switchAccount({ accountId: managed.id, interruptRunning: true })
              .pipe(Effect.flip),
          ).toMatchObject({
            _tag: "ProviderAccountError",
            message: expect.stringContaining("Sign in"),
          });
          expect(group(yield* service.list()).activeAccountId).toBe(original.id);
          expect(profiles).toHaveLength(2);
          hasPrivateCredential = true;
          expect(
            yield* service.switchAccount({ accountId: managed.id }).pipe(Effect.flip),
          ).toMatchObject({
            _tag: "ProviderAccountBusyError",
            runningTurnCount: 1,
          });
          expect(group(yield* service.list()).activeAccountId).toBe(original.id);
          running = false;
          const switched = group(yield* service.switchAccount({ accountId: managed.id }));
          expect(switched.activeAccountId).toBe(managed.id);
          expect(switched.accounts.find((a) => a.active)?.usage?.windows[0]?.usedPercent).toBe(82);
          expect(
            (yield* settings.getSettings).providerInstances[antigravityId]?.config,
          ).toMatchObject({
            binaryPath: "never-spawn-this-agy",
            accountHomePath: seeded!.homePath,
          });
          const restored = group(yield* service.switchAccount({ accountId: original.id }));
          expect(restored.accounts.find((a) => a.active)?.usage?.windows[0]?.usedPercent).toBe(17);
          expect(
            (yield* settings.getSettings).providerInstances[antigravityId]?.config,
          ).toMatchObject({
            binaryPath: "never-spawn-this-agy",
            accountHomePath: "",
          });
          usageAllowed = false;
          for (const account of group(yield* service.list()).accounts) {
            expect(account.usage?.windows ?? []).toHaveLength(0);
            expect(account.email).toBeUndefined();
          }
        }),
        false,
        {
          runningAntigravity: () => running,
          before: seedGoogleAccount,
          providers: [
            decodeProvider({
              ...provider,
              driver: "antigravity",
              instanceId: antigravityId,
              continuation: { groupKey: "antigravity:instance:antigravity" },
              auth: { status: "authenticated", email: "native@example.test" },
              usageLimits: undefined,
            }),
          ],
          googleProfiles: {
            hasPrivateCredential: () => Effect.sync(() => hasPrivateCredential),
            canReadUsage: Effect.sync(() => usageAllowed),
            auth: () => Effect.die("unexpected login"),
            usage: (profile) =>
              Effect.sync(() => {
                profiles.push(profile);
                return {
                  checkedAt: new Date(0).toISOString(),
                  windows: [
                    {
                      id: "gemini-5h",
                      kind: "session" as const,
                      label: "Gemini · 5-hour",
                      usedPercent: profile === seeded!.homePath ? 82 : 17,
                    },
                  ],
                };
              }),
          },
        },
      );
    },
  );

  it.effect(
    "switches Antigravity when the selected Claude/GPT quota runs out with Gemini quota remaining",
    () => {
      const limits = (percent: number) => ({
        checkedAt: new Date(0).toISOString(),
        windows: [
          {
            id: "gemini-weekly",
            label: "Weekly",
            kind: "weekly" as const,
            usedPercent: 10,
          },
          {
            id: "3p-weekly",
            label: "Claude and GPT weekly",
            kind: "weekly" as const,
            usedPercent: percent,
          },
        ],
      });
      const native = decodeProvider({
        ...provider,
        instanceId: antigravityId,
        driver: "antigravity",
        continuation: { groupKey: "antigravity:instance:antigravity" },
        usageLimits: limits(99),
      });
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const events = yield* Stream.toQueue(service.autoSwitchEvents, { capacity: "unbounded" });
          yield* service.setAutoSwitch({
            driver: "antigravity",
            enabled: true,
            antigravityQuotaPool: "thirdParty",
          });
          for (;;) {
            const event = yield* Queue.take(events);
            if (event._tag !== "switched") continue;
            expect(event).toMatchObject({
              driver: "antigravity",
              toAccountId: seeded!.id,
              trigger: "weekly",
            });
            break;
          }
          const accounts = (yield* service.list()).groups.find(
            (group) => group.driver === "antigravity",
          )!.accounts;
          expect(accounts.find((account) => account.active)).toMatchObject({
            id: seeded!.id,
            usage: limits(10),
          });
        }),
        false,
        {
          before: seedGoogleAccount,
          providers: [native],
          googleProfiles: {
            hasPrivateCredential: () => Effect.succeed(true),
            canReadUsage: Effect.succeed(true),
            auth: () => Effect.die("unexpected login"),
            usage: (profile) => Effect.succeed(limits(profile === seeded!.homePath ? 10 : 99)),
          },
        },
      );
    },
  );

  it.effect("binds a Google sign-in code to its owner and newly allocated profile", () => {
    const waiting = decodeAuthState({
      instanceId: antigravityId,
      phase: "waiting",
      flowId: "test-flow",
      message: null,
      expiresAt: null,
      authorizationUrl: "https://accounts.google.com/test",
      interaction: {
        id: "code",
        type: "credentials",
        fields: [{ name: "code", label: "Code", secret: true }],
      },
    });
    let profile: string | undefined;
    let response: unknown;
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        let loginId = "";
        const events = yield* service
          .startLogin("owner", { driver: "antigravity", label: "Team Google" })
          .pipe(
            Stream.tap((event) =>
              Effect.gen(function* () {
                if (event._tag === "started") loginId = event.loginId;
                if (event._tag === "browser") {
                  expect(event).toMatchObject({ url: waiting.authorizationUrl, needsCode: true });
                  expect(
                    (yield* service
                      .submitLoginCode("other-owner", { loginId, code: "wrong" })
                      .pipe(Effect.flip)).message,
                  ).toContain("not found");
                  yield* service.submitLoginCode("owner", { loginId, code: "test-code" });
                }
              }),
            ),
            Stream.runCollect,
          );
        const done = events.at(-1);
        expect(done?._tag).toBe("completed");
        if (done?._tag !== "completed") return;
        expect(response).toMatchObject({
          flowId: "test-flow",
          response: { type: "credentials", values: { code: "test-code" } },
        });
        expect(profile).toBe(
          NodePath.join(root, "state/userdata/fork/provider-accounts/antigravity", done.accountId),
        );
        const account = (yield* service.list()).groups
          .find((entry) => entry.driver === "antigravity")!
          .accounts.find((entry) => entry.id === done.accountId);
        expect(account).toMatchObject({ label: "Team Google", status: "ready", active: false });
      }),
      false,
      {
        googleProfiles: {
          hasPrivateCredential: () => Effect.succeed(true),
          canReadUsage: Effect.succeed(true),
          auth: (path) =>
            Effect.gen(function* () {
              profile = path;
              const accepted = yield* Deferred.make<void>();
              const complete = { ...waiting, phase: "succeeded" as const };
              return {
                start: () => Effect.succeed(waiting),
                complete: () => Effect.die("unexpected callback"),
                respond: (_owner, input) =>
                  Effect.gen(function* () {
                    response = input;
                    yield* Deferred.succeed(accepted, undefined);
                    return complete;
                  }),
                subscribe: () =>
                  Stream.succeed(waiting).pipe(
                    Stream.concat(
                      Stream.fromEffect(Deferred.await(accepted).pipe(Effect.as(complete))),
                    ),
                  ),
                cancel: () => Effect.succeed(complete),
                logout: () => Effect.die("unexpected logout"),
              };
            }),
          usage: () => Effect.succeed({ checkedAt, windows: [] }),
        },
      },
    );
  });

  it.effect(
    "hides Google account operations when the native instance has no personal-profile capability",
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          expect(
            (yield* service.list()).groups.some((group) => group.driver === "antigravity"),
          ).toBe(false);
          expect(
            yield* service
              .setAutoSwitch({ driver: "antigravity", enabled: true })
              .pipe(Effect.flip),
          ).toMatchObject({ message: expect.stringContaining("personal Google sign-in") });
        }),
      ),
  );

  it.effect(
    "refreshes active Claude usage through a deduplicated gate and honors 429 backoff",
    () => {
      let calls = 0;
      let invalidations = 0;
      let limited = false;
      let live = decodeProvider({
        ...provider,
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        auth: { status: "authenticated", email: "active@example.test", label: "Claude Max" },
        checkedAt: new Date(-60_000).toISOString(),
        usageLimits: {
          checkedAt: new Date(-60_000).toISOString(),
          windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 10 }],
        },
      });
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const id = (yield* service.list()).groups.find(
            (group) => group.driver === "claudeAgent",
          )!.activeAccountId!;
          const active = (snapshot: ProviderAccountsSnapshot) =>
            snapshot.groups
              .find((group) => group.driver === "claudeAgent")!
              .accounts.find((account) => account.active)!;
          const refresh = () => service.refreshUsage({ accountIds: [id], force: true });
          const first = active(yield* refresh());
          expect(first.usage?.windows[0]?.usedPercent).toBe(23);
          expect(calls).toBe(1);
          expect(invalidations).toBe(1);
          yield* refresh();
          expect(calls).toBe(1);
          yield* TestClock.adjust("1 minute");
          limited = true;
          const blocked = active(yield* refresh());
          expect(blocked.usage?.windows[0]?.usedPercent).toBe(23);
          expect(blocked.usage?.unavailable?.reason).toBe("probeFailed");
          expect(blocked.usageRefresh).toEqual({
            nextAllowedAt: new Date(31 * 60_000).toISOString(),
            rateLimited: true,
          });
          yield* refresh();
          expect(calls).toBe(2);
          expect(invalidations).toBe(2);
          yield* TestClock.adjust("30 minutes");
          limited = false;
          const recovered = active(yield* refresh());
          expect(recovered.usage?.windows[0]?.usedPercent).toBe(69);
          expect(recovered.usage?.unavailable).toBeUndefined();
          expect(recovered.usageRefresh?.rateLimited).toBe(false);
          expect(calls).toBe(3);
        }),
        false,
        {
          providers: [live],
          environment: [],
          invalidateClaudeCaches: Effect.sync(() => {
            invalidations++;
          }),
          providerRegistry: Effect.succeed({
            getProviders: Effect.sync(() => [provider, live]),
            refreshInstance: () =>
              Effect.gen(function* () {
                calls++;
                const at = new Date(yield* Clock.currentTimeMillis).toISOString();
                live = {
                  ...live,
                  checkedAt: at,
                  usageLimits: limited
                    ? {
                        ...live.usageLimits!,
                        probeCheckedAt: at,
                        unavailable: {
                          reason: "probeFailed",
                          message: "Claude usage rate limited (429). Retry-After: 1800",
                        },
                      }
                    : {
                        checkedAt: at,
                        probeCheckedAt: at,
                        windows: [
                          {
                            id: "five_hour",
                            kind: "session",
                            label: "Session",
                            usedPercent: calls * 23,
                          },
                        ],
                      },
                };
                return [provider, live];
              }),
          }),
        },
      );
    },
  );

  const seedManaged = (low = false, pending = false, backoff = false) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const registry = yield* Effect.promise(() =>
        createProviderAccountRegistry({ stateDir: config.stateDir }),
      );
      yield* Effect.promise(() => registry.list("codex", "", NodePath.join(root, "codex")));
      const entry = yield* Effect.promise(() =>
        registry.createManaged({
          driver: "codex",
          label: "Other",
          sharedHomePath: NodePath.join(root, "codex"),
        }),
      );
      if (!pending)
        yield* Effect.promise(() =>
          registry.update(entry.id, {
            status: "ready",
            lastUsage: {
              ...(backoff
                ? {
                    lastAttemptAt: 0,
                    nextAllowedAt: 15 * 60_000,
                    consecutiveFailures: 1,
                    lastFailureKind: "rateLimited" as const,
                  }
                : {}),
              email: "other@example.test",
              checkedAt,
              ...(low
                ? {
                    usage: {
                      checkedAt,
                      windows: [
                        { id: "session", label: "5h", kind: "session" as const, usedPercent: 95 },
                      ],
                    },
                  }
                : {}),
            },
          }),
        );
      return { ...entry, id: ProviderAccountId.make(entry.id) };
    });

  /** Default plus saved Claude stores with distinct lineages, matching the service's paths. */
  async function seedClaudeStores(names: readonly string[]) {
    const stateDir = NodePath.join(root, "state/userdata");
    const activeHome = NodePath.join(root, "claude");
    const registry = await createProviderAccountRegistry({ stateDir });
    const group = await registry.list("claudeAgent", activeHome, activeHome, activeHome);
    const identity = (name: string) => ({
      emailAddress: `${name}@example.test`,
      accountUuid: `uuid-${name}`,
    });
    const credentials = (name: string) => ({
      claudeAiOauth: { accessToken: `access-${name}`, refreshToken: `refresh-${name}` },
    });
    await NodeFSP.mkdir(activeHome, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(activeHome, ".credentials.json"),
      JSON.stringify(credentials("default")),
    );
    await NodeFSP.writeFile(
      NodePath.join(activeHome, ".claude.json"),
      JSON.stringify({ oauthAccount: identity("default") }),
    );
    await registry.update(group.activeAccountId, {
      lastUsage: { email: "default@example.test", accountUuid: "uuid-default", checkedAt },
    });
    const ids: Record<string, string> = { default: group.activeAccountId };
    const homes: Record<string, string> = { default: activeHome };
    for (const name of names) {
      const entry = await registry.createManaged({
        driver: "claudeAgent",
        label: name,
        sharedHomePath: activeHome,
      });
      await registry.update(entry.id, {
        status: "ready",
        lastUsage: { email: `${name}@example.test`, accountUuid: `uuid-${name}`, checkedAt },
      });
      await NodeFSP.writeFile(
        NodePath.join(entry.homePath, ".credentials.json"),
        JSON.stringify(credentials(name)),
      );
      await NodeFSP.writeFile(
        NodePath.join(entry.homePath, ".claude.json"),
        JSON.stringify({ oauthAccount: identity(name) }),
      );
      ids[name] = entry.id;
      homes[name] = entry.homePath;
    }
    return { stateDir, activeHome, ids, homes, credentials, identity };
  }
  const readJson = (path: string) =>
    Effect.promise(async () => JSON.parse(await NodeFSP.readFile(path, "utf8")));
  const claudeGroup = (snapshot: ProviderAccountsSnapshot) =>
    snapshot.groups.find((group) => group.driver === "claudeAgent")!;

  it.effect(
    "captures defaults, uses active snapshots without probing, and renames labels only",
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const snapshot = yield* service.list();
          const codex = snapshot.groups.find((group) => group.driver === "codex")!;
          expect(codex.accounts).toHaveLength(1);
          expect(codex.accounts[0]).toMatchObject({
            active: true,
            email: "default@example.test",
            plan: "Default plan",
            usage: provider.usageLimits,
          });
          expect(codex.warning).toContain("OPENAI_API_KEY");
          expect(JSON.stringify(snapshot)).not.toContain("private-value");
          const refreshed = yield* service.refreshUsage({ force: true });
          expect(refreshed).toEqual(snapshot);
          yield* service.rename({ accountId: codex.activeAccountId!, label: "Personal" });
          const settings = yield* ServerSettings.ServerSettingsService;
          expect((yield* settings.getSettings).providerInstances[codexId]?.displayName).toBe(
            "Keep this instance name",
          );
          expect(
            (yield* service.list()).groups.find((group) => group.driver === "codex")?.accounts[0]
              ?.label,
          ).toBe("Personal");
        }),
      ),
  );

  it.effect.each([
    { allowed: "claudeAgent", reason: "policy does not allow" },
    { allowed: "codex", reason: "policy does not allow" },
    { allowed: "claudeAgent", reason: "managed ChatGPT" },
  ] as const)(
    "keeps $allowed accounts usable when the other driver is blocked by $reason",
    ({ allowed, reason }) => {
      const blocked = allowed === "codex" ? "claudeAgent" : "codex";
      const start = vi.fn(async () => {});
      let callbacks: ProviderAccountLoginOptions;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          expect((yield* service.list()).groups.map((group) => group.driver)).toEqual([allowed]);
          expect(
            (yield* service.refreshUsage({ force: true })).groups.map((group) => group.driver),
          ).toEqual([allowed]);
          const failure = yield* service
            .startLogin("owner", { driver: blocked })
            .pipe(Stream.runCollect, Effect.flip);
          expect(failure.message).toContain(reason);
          expect(start).not.toHaveBeenCalled();
          if (blocked === "codex") {
            const accountId = ProviderAccountId.make(seeded!.id);
            for (const operation of [
              service.rename({ accountId, label: "Blocked rename" }),
              service.remove({ accountId }),
              service.setAutoSwitchExcluded({ accountId, excluded: true }),
              service.switchAccount({ accountId }),
            ]) {
              expect((yield* operation.pipe(Effect.flip)).message).toContain(reason);
            }
          }
          yield* Effect.promise(() =>
            expect(callbacks.prepare({ driver: blocked })).rejects.toThrow(reason),
          );
          expect(
            yield* service.setAutoSwitch({ driver: blocked, enabled: true }).pipe(Effect.flip),
          ).toMatchObject({ _tag: "ProviderAccountError" });
          if (blocked === "claudeAgent")
            expect(
              yield* service.setWindowPrimer({ driver: blocked, enabled: true }).pipe(Effect.flip),
            ).toMatchObject({ _tag: "ProviderAccountError" });
        }),
        allowed === "claudeAgent",
        {
          ...(reason === "managed ChatGPT"
            ? { managedCodex: true }
            : {
                managedPolicy: {
                  organization: "Fixture",
                  lockedSettings: [],
                  limits: { providers: { allowedDrivers: [ProviderDriverKind.make(allowed)] } },
                },
              }),
          login: (options) => {
            callbacks = options;
            return {
              start,
              isBusy: () => false,
              logout: async () => {},
              submitCode: async () => {},
              cancel: async () => {},
            };
          },
        },
      );
    },
  );

  it.effect(
    "ignores a managed ChatGPT snapshot while the existing CLI instance is rebuilding",
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const codex = (yield* service.list()).groups.find((group) => group.driver === "codex")!;
          const account = codex.accounts.find((entry) => entry.active)!;
          expect(account.email).toBeUndefined();
          expect(account.usage).toBeUndefined();
        }),
        false,
        {
          providerRegistry: Effect.succeed({
            getProviders: Effect.succeed([
              { ...provider, auth: { ...provider.auth, subscriptionSharing: true } },
            ]),
          }),
        },
      ),
  );

  it.effect(
    "switches only the shadow home and never assigns the old snapshot to the new account",
    () =>
      run(
        Effect.gen(function* () {
          const managed = seeded!;
          const service = yield* ProviderAccountsService;
          yield* service.list();
          const switched = yield* service.switchAccount({ accountId: managed.id });
          const active = switched.groups
            .find((group) => group.driver === "codex")
            ?.accounts.find((account) => account.active);
          expect(active).toMatchObject({ id: managed.id, email: "other@example.test" });
          expect(active?.usage).toBeUndefined();
          const settings = yield* ServerSettings.ServerSettingsService;
          expect((yield* settings.getSettings).providerInstances[codexId]?.config).toMatchObject({
            homePath: NodePath.join(root, "codex"),
            shadowHomePath: managed.homePath,
          });
          expect(yield* service.remove({ accountId: managed.id }).pipe(Effect.flip)).toMatchObject({
            _tag: "ProviderAccountError",
          });
        }),
        true,
      ),
  );

  it.effect("returns the changed-home warning as a typed RPC error without changing settings", () =>
    run(
      Effect.gen(function* () {
        const managed = seeded!;
        const service = yield* ProviderAccountsService;
        yield* service.list();
        const settings = yield* ServerSettings.ServerSettingsService;
        const current = yield* settings.getSettings;
        yield* settings.updateSettings({
          providerInstances: {
            ...current.providerInstances,
            [codexId]: {
              ...current.providerInstances[codexId]!,
              config: { homePath: NodePath.join(root, "changed-codex") },
            },
          },
        });
        const warning = (yield* service.list()).groups.find(
          (group) => group.driver === "codex",
        )?.warning;
        expect(warning).toContain("Codex home changed in Settings.");
        const handlers = makeProviderAccountsRpcHandlers({
          providerAccounts: service,
          currentSessionId: "test-session",
        });
        const error = yield* handlers[WS_METHODS.providerAccountsSwitch]({
          accountId: managed.id,
        }).pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "ProviderAccountError",
          message: expect.stringContaining("restore it in Settings to switch."),
        });
        expect((yield* settings.getSettings).providerInstances[codexId]?.config).toEqual({
          homePath: NodePath.join(root, "changed-codex"),
        });
      }),
      true,
    ),
  );

  it.effect("forgets external accounts without logging out or deleting their homes", () =>
    run(
      Effect.gen(function* () {
        const externalHome = NodePath.join(root, "external");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(externalHome);
          await NodeFSP.writeFile(NodePath.join(externalHome, "auth.json"), "leave-me-alone");
        });
        const service = yield* ProviderAccountsService;
        const initial = yield* service.list();
        const defaultId = initial.groups.find(
          (group) => group.driver === "codex",
        )!.activeAccountId!;
        expect(yield* service.remove({ accountId: defaultId }).pipe(Effect.flip)).toMatchObject({
          _tag: "ProviderAccountError",
        });
        const settings = yield* ServerSettings.ServerSettingsService;
        const current = yield* settings.getSettings;
        yield* settings.updateSettings({
          providerInstances: {
            ...current.providerInstances,
            [codexId]: {
              ...current.providerInstances[codexId]!,
              config: { homePath: NodePath.join(root, "codex"), shadowHomePath: externalHome },
            },
          },
        });
        const externalId = (yield* service.list()).groups.find(
          (group) => group.driver === "codex",
        )!.activeAccountId!;
        yield* service.switchAccount({ accountId: defaultId });
        const removed = yield* service.remove({ accountId: externalId });
        expect(
          removed.groups
            .flatMap((group) => group.accounts)
            .some((entry) => entry.id === externalId),
        ).toBe(false);
        expect(
          yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(externalHome, "auth.json"), "utf8"),
          ),
        ).toBe("leave-me-alone");
      }),
    ),
  );
  it.effect("defaults auto-switch off and persists validated environment settings", () =>
    run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        const initial = yield* service.list();
        expect(
          initial.groups.every(
            (group) =>
              !group.autoSwitch.enabled &&
              group.autoSwitch.state === "off" &&
              group.autoSwitch.thresholdPercent === (group.driver === "claudeAgent" ? 20 : 10) &&
              group.autoSwitch.weeklyThresholdPercent === 2,
          ),
        ).toBe(true);
        const enabled = yield* service.setAutoSwitch({
          driver: "codex",
          enabled: true,
          thresholdPercent: 25,
        });
        expect(enabled.groups.find((group) => group.driver === "codex")?.autoSwitch).toMatchObject({
          enabled: true,
          thresholdPercent: 25,
          weeklyThresholdPercent: 2,
        });
        // Only the sent threshold changes.
        const weekly = yield* service.setAutoSwitch({
          driver: "codex",
          enabled: true,
          weeklyThresholdPercent: 5,
        });
        expect(weekly.groups.find((group) => group.driver === "codex")?.autoSwitch).toMatchObject({
          thresholdPercent: 25,
          weeklyThresholdPercent: 5,
        });
        for (const thresholdPercent of [4, 51, 10.5]) {
          expect(
            yield* service
              .setAutoSwitch({ driver: "codex", enabled: true, thresholdPercent })
              .pipe(Effect.flip),
          ).toMatchObject({ _tag: "ProviderAccountError" });
        }
        yield* service.setAutoSwitch({ driver: "codex", enabled: false });
        const config = yield* ServerConfig.ServerConfig;
        expect(
          initial.groups.find((group) => group.driver === "claudeAgent")?.autoSwitch
            .includeFableUsage,
        ).toBe(false);
        yield* service.setAutoSwitch({
          driver: "claudeAgent",
          enabled: true,
          includeFableUsage: true,
        });
        const unchanged = yield* service.setAutoSwitch({ driver: "claudeAgent", enabled: false });
        expect(
          unchanged.groups.find((group) => group.driver === "claudeAgent")?.autoSwitch
            .includeFableUsage,
        ).toBe(true);
        const persisted = yield* Effect.promise(async () => {
          const registry = await createProviderAccountRegistry({ stateDir: config.stateDir });
          expect((await registry.getAutoSwitch("claudeAgent")).includeFableUsage).toBe(true);
          return registry.getAutoSwitch("codex");
        });
        expect(persisted).toEqual({
          enabled: false,
          thresholdPercent: 25,
          weeklyThresholdPercent: 5,
        });
        const disabled = yield* service.setAutoSwitch({
          driver: "claudeAgent",
          enabled: false,
          includeFableUsage: false,
        });
        expect(
          disabled.groups.find((group) => group.driver === "claudeAgent")?.autoSwitch
            .includeFableUsage,
        ).toBe(false);
        expect(
          yield* service
            .setAutoSwitch({ driver: "codex", enabled: false, includeFableUsage: true })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "ProviderAccountError" });
        expect(
          (yield* service.list()).groups.find((group) => group.driver === "codex")?.autoSwitch
            .state,
        ).toBe("off");
      }),
    ),
  );

  // S6: a manual switch records only its time, which delays proactive rebalancing.
  it.effect("a manual switch, even to a low account, records its time but no hold or history", () =>
    run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        yield* TestClock.adjust(42_000);
        yield* service.switchAccount({ accountId: seeded!.id });
        yield* TestClock.adjust(1_000);
        // Already active: nothing switched, so nothing is recorded.
        yield* service.switchAccount({ accountId: seeded!.id });
        const config = yield* ServerConfig.ServerConfig;
        const persisted = yield* Effect.promise(async () => {
          const registry = await createProviderAccountRegistry({ stateDir: config.stateDir });
          return registry.getAutoSwitch("codex");
        });
        expect(persisted).toEqual({
          enabled: false,
          thresholdPercent: 10,
          weeklyThresholdPercent: 2,
          lastManualSwitchAt: new Date(42_000).toISOString(),
        });
      }),
      "low",
    ),
  );
  it.effect(
    "hot-switches Claude during a running turn without changing settings and routes active re-login home",
    () => {
      let callbacks: ProviderAccountLoginOptions;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const initial = (yield* service.list()).groups.find(
            (group) => group.driver === "claudeAgent",
          )!;
          const prepared = yield* Effect.promise(() =>
            callbacks.prepare({ driver: "claudeAgent", label: "Claude work" }),
          );
          yield* Effect.promise(async () => {
            const activeHome = NodePath.join(root, "claude");
            await NodeFSP.mkdir(activeHome, { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(activeHome, ".credentials.json"),
              JSON.stringify({
                claudeAiOauth: {
                  accessToken: "test-default",
                  refreshToken: "test-default-refresh",
                },
                mcpOAuth: { keep: true },
              }),
            );
            await NodeFSP.writeFile(
              NodePath.join(activeHome, ".claude.json"),
              JSON.stringify({
                oauthAccount: { emailAddress: "default-claude@example.test" },
                theme: "dark",
              }),
            );
            await NodeFSP.writeFile(
              NodePath.join(prepared.homePath, ".credentials.json"),
              JSON.stringify({
                claudeAiOauth: {
                  accessToken: "test-managed",
                  refreshToken: "test-managed-refresh",
                },
              }),
            );
            await NodeFSP.writeFile(
              NodePath.join(prepared.homePath, ".claude.json"),
              JSON.stringify({
                oauthAccount: { emailAddress: "claude@example.test" },
              }),
            );
            await callbacks.complete(prepared, { email: "claude@example.test" });
          });
          const settings = yield* ServerSettings.ServerSettingsService;
          const before = yield* settings.getSettings;
          const switched = yield* service.switchAccount({
            accountId: ProviderAccountId.make(prepared.accountId),
            interruptRunning: true,
          });
          expect(switched.groups.find((group) => group.driver === "claudeAgent")).toMatchObject({
            switchMode: "hot",
            activeAccountId: prepared.accountId,
          });
          expect(yield* settings.getSettings).toEqual(before);
          const relogin = yield* Effect.promise(() =>
            callbacks.prepare({
              driver: "claudeAgent",
              accountId: ProviderAccountId.make(prepared.accountId),
            }),
          );
          expect(relogin.homePath).toBe(NodePath.join(root, "claude"));
          expect(relogin.claudeActive).toBe(true);
          // A terminal login replaced the checked-out identity while its sessions kept running.
          yield* Effect.promise(async () => {
            await NodeFSP.writeFile(
              NodePath.join(relogin.homePath, ".credentials.json"),
              JSON.stringify({
                claudeAiOauth: {
                  accessToken: "test-terminal",
                  refreshToken: "test-terminal-refresh",
                },
                mcpOAuth: { keep: true },
              }),
            );
            await NodeFSP.writeFile(
              NodePath.join(relogin.homePath, ".claude.json"),
              JSON.stringify({
                oauthAccount: { emailAddress: "terminal@example.test" },
                theme: "dark",
              }),
            );
          });
          const restored = yield* service.switchAccount({ accountId: initial.activeAccountId! });
          const accounts = restored.groups.find(
            (group) => group.driver === "claudeAgent",
          )!.accounts;
          expect(accounts.find((account) => account.id === prepared.accountId)).toMatchObject({
            status: "signedOut",
            message: claudeTerminalSignedOutMessage,
          });
          expect(
            accounts.find((account) => account.email === "terminal@example.test"),
          ).toMatchObject({
            kind: "managed",
            active: false,
            status: "ready",
          });
          expect((yield* settings.getSettings).providerInstances[claudeId]?.config).toMatchObject({
            homePath: "",
          });
        }),
        false,
        {
          claudeHomePath: "",
          runningClaude: true,
          login: (options) => {
            callbacks = options;
            return new ProviderAccountLogin(options);
          },
        },
      );
    },
  );

  it.effect.each(["other@example.test", "new@example.test", "default@example.test"])(
    "re-login persists authoritative identity %s",
    (identity) => {
      let callbacks: ProviderAccountLoginOptions;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const prepared = yield* Effect.promise(() =>
            callbacks.prepare({ driver: "codex", accountId: seeded!.id }),
          );
          const outcome = yield* Effect.promise(() =>
            callbacks.complete(prepared, { email: identity, plan: "Updated plan" }),
          );
          const account = (yield* service.list()).groups
            .flatMap((group) => group.accounts)
            .find((entry) => entry.id === seeded!.id)!;
          expect(account).toMatchObject({
            email: identity,
            plan: "Updated plan",
            status: identity === "default@example.test" ? "error" : "ready",
          });
          if (identity === "default@example.test") {
            expect(account.message).toBe(
              "Signed in as default@example.test, which is already saved as Default. Sign in again with the right account.",
            );
            expect(outcome).toEqual({ message: account.message });
            expect(
              yield* service.switchAccount({ accountId: account.id }).pipe(Effect.flip),
            ).toMatchObject({ _tag: "ProviderAccountError", message: account.message });
            yield* service.refreshUsage({ accountIds: [account.id], force: true });
            expect(
              (yield* service.list()).groups
                .flatMap((group) => group.accounts)
                .find((entry) => entry.id === account.id)?.status,
            ).toBe("error");
            yield* Effect.promise(() =>
              callbacks.complete(prepared, { email: "corrected@example.test" }),
            );
            const corrected = (yield* service.list()).groups
              .flatMap((group) => group.accounts)
              .find((entry) => entry.id === account.id)!;
            expect(corrected).toMatchObject({ status: "ready", email: "corrected@example.test" });
            expect(corrected.message).toBeUndefined();
          } else expect(outcome).toBeUndefined();
        }),
        true,
        {
          login: (options) => {
            callbacks = options;
            return new ProviderAccountLogin(options);
          },
        },
      );
    },
  );

  it.effect(
    "re-login of Default or of an account's own identity is never rejected as a duplicate",
    () => {
      let callbacks: ProviderAccountLoginOptions;
      const codexAccounts = (snapshot: ProviderAccountsSnapshot) =>
        snapshot.groups.find((group) => group.driver === "codex")!.accounts;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const initial = codexAccounts(yield* service.list());
          const defaultId = initial.find((account) => account.kind === "default")!.id;
          yield* service.switchAccount({ accountId: seeded!.id });
          // Default signs in as the identity already saved for Other: Default must stay repairable.
          const relogin = yield* Effect.promise(() =>
            callbacks.prepare({ driver: "codex", accountId: defaultId }),
          );
          const outcome = yield* Effect.promise(() =>
            callbacks.complete(relogin, { email: "Other@Example.test" }),
          );
          expect(outcome).toBeUndefined();
          const afterDefault = codexAccounts(yield* service.list());
          const repaired = afterDefault.find((account) => account.id === defaultId)!;
          expect(repaired).toMatchObject({ status: "ready", email: "Other@Example.test" });
          expect(repaired.message).toBeUndefined();
          // The other copy is the one flagged, so it can be removed.
          expect(afterDefault.find((account) => account.id === seeded!.id)).toMatchObject({
            duplicateOf: defaultId,
          });
          // The flagged copy signing in again as its own identity is not rejected either.
          const own = yield* Effect.promise(() =>
            callbacks.prepare({ driver: "codex", accountId: seeded!.id }),
          );
          expect(
            yield* Effect.promise(() => callbacks.complete(own, { email: "other@example.test" })),
          ).toBeUndefined();
          const copy = codexAccounts(yield* service.list()).find(
            (account) => account.id === seeded!.id,
          )!;
          expect(copy).toMatchObject({ status: "ready", duplicateOf: defaultId });
          expect(copy.message).toBeUndefined();
        }),
        true,
        {
          login: (options) => {
            callbacks = options;
            return new ProviderAccountLogin(options);
          },
        },
      );
    },
  );

  it.effect("labels a new login without a name with its email and keeps list order", () => {
    let callbacks: ProviderAccountLoginOptions;
    const codexAccounts = (snapshot: ProviderAccountsSnapshot) =>
      snapshot.groups.find((group) => group.driver === "codex")!.accounts;
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        const unnamed = yield* Effect.promise(() => callbacks.prepare({ driver: "codex" }));
        expect(unnamed.unnamed).toBe(true);
        yield* Effect.promise(() => callbacks.complete(unnamed, { email: "new@example.test" }));
        const named = yield* Effect.promise(() =>
          callbacks.prepare({ driver: "codex", label: "Work" }),
        );
        expect(named.unnamed).toBeUndefined();
        yield* Effect.promise(() => callbacks.complete(named, { email: "work@example.test" }));
        const accounts = codexAccounts(yield* service.list());
        expect(accounts.map((account) => account.label)).toEqual([
          "Default",
          "Other",
          "new@example.test",
          "Work",
        ]);
        // Renaming never moves an account to the end of the list.
        yield* service.rename({ accountId: seeded!.id, label: "Renamed" });
        expect(codexAccounts(yield* service.list()).map((account) => account.label)).toEqual([
          "Default",
          "Renamed",
          "new@example.test",
          "Work",
        ]);
      }),
      true,
      {
        login: (options) => {
          callbacks = options;
          return new ProviderAccountLogin(options);
        },
      },
    );
  });

  it.effect("pending managed re-login can finish with a previously unknown identity", () => {
    let callbacks: ProviderAccountLoginOptions;
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        const prepared = yield* Effect.promise(() =>
          callbacks.prepare({ driver: "codex", accountId: seeded!.id }),
        );
        expect(prepared.existing).toBe(false);
        yield* Effect.promise(() => callbacks.complete(prepared, { email: "first@example.test" }));
        const account = (yield* service.list()).groups
          .flatMap((group) => group.accounts)
          .find((entry) => entry.id === seeded!.id)!;
        expect(account).toMatchObject({ status: "ready", email: "first@example.test" });
      }),
      true,
      {
        pending: true,
        login: (options) => {
          callbacks = options;
          return new ProviderAccountLogin(options);
        },
      },
    );
  });

  it.effect("closing a login stream aborts and awaits native login cleanup", () => {
    let cleaned = false;
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        const events = yield* service
          .startLogin("test-owner", { driver: "codex" })
          .pipe(Stream.take(1), Stream.runCollect, Effect.scoped);
        expect(events[0]?._tag).toBe("verifying");
        expect(cleaned).toBe(true);
      }),
      false,
      {
        login: (options) => {
          const login = new ProviderAccountLogin(options);
          vi.spyOn(login, "start").mockImplementation(async (_owner, _input, emit, signal) => {
            emit({ _tag: "verifying" });
            await new Promise<void>((resolve) => {
              if (signal?.aborted) resolve();
              else signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            await Promise.resolve();
            cleaned = true;
          });
          return login;
        },
      },
    );
  });

  it.effect("cancelling a pending managed re-login removes its home and registry entry", () => {
    let callbacks: ProviderAccountLoginOptions;
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        const prepared = yield* Effect.promise(() =>
          callbacks.prepare({ driver: "codex", accountId: seeded!.id }),
        );
        expect(prepared.existing).toBe(false);
        yield* Effect.promise(() => callbacks.cleanup(prepared));
        expect(
          (yield* service.list()).groups
            .flatMap((group) => group.accounts)
            .some((entry) => entry.id === seeded!.id),
        ).toBe(false);
        expect(
          yield* Effect.promise(() =>
            NodeFSP.stat(seeded!.homePath).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(false);
      }),
      true,
      {
        pending: true,
        login: (options) => {
          callbacks = options;
          return new ProviderAccountLogin(options);
        },
      },
    );
  });

  it.effect("publishes mutation invalidations to multiple subscribers without replay", () => {
    let callbacks: ProviderAccountLoginOptions;
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        const first = yield* Stream.toQueue(service.autoSwitchEvents, { capacity: "unbounded" });
        const second = yield* Stream.toQueue(service.autoSwitchEvents, { capacity: "unbounded" });
        // Activity-log hints ride along; they never replace the list invalidation.
        const nextListChange = (queue: typeof first) =>
          Effect.gen(function* () {
            for (;;) {
              const event = yield* Queue.take(queue);
              if (event._tag !== "changed" || !event.activity) return event;
            }
          });
        const expectChanged = Effect.gen(function* () {
          expect(yield* nextListChange(first)).toEqual({ _tag: "changed", driver: "codex" });
          expect(yield* nextListChange(second)).toEqual({ _tag: "changed", driver: "codex" });
        });
        yield* service.rename({ accountId: seeded!.id, label: "Renamed" });
        yield* expectChanged;
        yield* service.setAutoSwitch({ driver: "codex", enabled: false, thresholdPercent: 15 });
        yield* expectChanged;
        const prepared = yield* Effect.promise(() =>
          callbacks.prepare({ driver: "codex", accountId: seeded!.id }),
        );
        yield* Effect.promise(() => callbacks.complete(prepared, { email: "other@example.test" }));
        yield* expectChanged;
        yield* service.switchAccount({ accountId: seeded!.id });
        yield* expectChanged;
        const third = yield* Stream.toQueue(service.autoSwitchEvents, { capacity: "unbounded" });
        yield* service.rename({ accountId: seeded!.id, label: "Latest" });
        yield* expectChanged;
        // The list change and the rename's activity hint, in whichever order they land.
        const latest = [yield* Queue.take(third), yield* Queue.take(third)];
        expect(latest).toHaveLength(2);
        expect(latest).toEqual(
          expect.arrayContaining([
            { _tag: "changed", driver: "codex" },
            { _tag: "changed", driver: "codex", activity: true },
          ]),
        );
        expect(yield* Queue.size(third)).toBe(0);
      }),
      true,
      {
        login: (options) => {
          callbacks = options;
          return new ProviderAccountLogin(options);
        },
      },
    );
  });

  it.effect("probes a signed-in account once after login, within the shared budget", () => {
    let callbacks: ProviderAccountLoginOptions;
    let calls = 0;
    const probe: Probe = (() =>
      Effect.sync(() => {
        calls++;
        return {
          checkedAt,
          status: "ready",
          usage: {
            checkedAt,
            windows: [{ id: "s", label: "5h", kind: "session", usedPercent: 42 }],
          },
        } satisfies AccountUsage;
      })) as unknown as Probe;
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        const events = yield* Stream.toQueue(service.autoSwitchEvents, { capacity: "unbounded" });
        // The re-login's activity hint arrives on its own; only list changes are counted.
        const nextListChange = () =>
          Effect.gen(function* () {
            for (;;) {
              const event = yield* Queue.take(events);
              if (event._tag !== "changed" || !event.activity) return event;
            }
          });
        const prepared = yield* Effect.promise(() =>
          callbacks.prepare({ driver: "codex", accountId: seeded!.id }),
        );
        // Login publishes once on completion and once more after its background probe.
        const signIn = Effect.gen(function* () {
          yield* Effect.promise(() =>
            callbacks.complete(prepared, { email: "other@example.test" }),
          );
          expect(yield* nextListChange()).toEqual({ _tag: "changed", driver: "codex" });
          expect(yield* nextListChange()).toEqual({ _tag: "changed", driver: "codex" });
        });
        yield* signIn;
        expect(calls).toBe(1);
        const account = (yield* service.list()).groups
          .flatMap((group) => group.accounts)
          .find((entry) => entry.id === seeded!.id)!;
        expect(account.usage?.windows[0]?.usedPercent).toBe(42);
        // Each sign-in bypasses the per-account floor, but the 4-per-5-minute budget holds.
        for (let attempt = 0; attempt < 4; attempt++) yield* signIn;
        expect(calls).toBe(4);
      }),
      true,
      {
        probe,
        login: (options) => {
          callbacks = options;
          return new ProviderAccountLogin(options);
        },
      },
    );
  });

  it.effect.each([true, false])(
    "resolves secret-backed login environments without falling back to the host (readable: %s)",
    (readable) => {
      let callbacks: ProviderAccountLoginOptions;
      return run(
        Effect.gen(function* () {
          if (!readable) {
            yield* Effect.promise(() =>
              expect(callbacks.prepare({ driver: "codex", accountId: seeded!.id })).rejects.toThrow(
                "Could not resolve provider environment secrets.",
              ),
            );
            return;
          }
          const prepared = yield* Effect.promise(() =>
            callbacks.prepare({ driver: "codex", accountId: seeded!.id }),
          );
          expect(prepared.environment?.CODEX_HOME).toBe(
            NodePath.join(root, "host-home", "probe-home"),
          );
          expect(prepared.environment?.LITERAL).toBe("~/literal");
          expect(prepared.environment).not.toHaveProperty("T3CODE_CODEX_LAUNCH_ARGS");
        }),
        true,
        {
          environment: [
            {
              name: "CODEX_HOME",
              value: { provider: SecretProviderId.make("vault"), reference: "test-home" },
              sensitive: true,
            },
            { name: "LITERAL", value: "~/literal", sensitive: false },
          ],
          secretValues: readable ? ["~/probe-home"] : [undefined],
          hostEnvironment: { T3CODE_CODEX_LAUNCH_ARGS: "--unsafe-override" },
          managedPolicy: { organization: "Fixture", lockedSettings: [] },
          login: (options) => {
            callbacks = options;
            return new ProviderAccountLogin(options);
          },
        },
      );
    },
  );

  it.effect("retries registry loading after a transient invalid file is repaired", () =>
    run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        expect(yield* service.list().pipe(Effect.flip)).toMatchObject({
          _tag: "ProviderAccountError",
        });
        yield* Effect.promise(() =>
          NodeFSP.rm(NodePath.join(root, "state/userdata/fork/provider-accounts/accounts.json")),
        );
        expect((yield* service.list()).groups).toHaveLength(2);
      }),
      false,
      {
        before: async () => {
          const directory = NodePath.join(root, "state/userdata/fork/provider-accounts");
          await NodeFSP.mkdir(directory, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(directory, "accounts.json"), "temporarily invalid");
        },
      },
    ),
  );
  it.effect("returns persisted usage backoff without spawning even for forced refresh", () =>
    run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        const result = yield* service.refreshUsage({ accountIds: [seeded!.id], force: true });
        const account = result.groups
          .flatMap((group) => group.accounts)
          .find((entry) => entry.id === seeded!.id)!;
        expect(account.status).toBe("ready");
        expect(account.usageRefresh).toEqual({
          nextAllowedAt: new Date(15 * 60_000).toISOString(),
          rateLimited: true,
        });
      }),
      true,
      { backoff: true },
    ),
  );
  it.effect("warns and refuses hot switching when Claude home points inside saved stores", () =>
    run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        const group = (yield* service.list()).groups.find(
          (entry) => entry.driver === "claudeAgent",
        )!;
        const message =
          "Claude home points at a saved account store. Reset the Claude config directory in Settings to use hot switching.";
        expect(group.warning).toBe(message);
        expect(
          yield* service
            .switchAccount({ accountId: group.activeAccountId!, interruptRunning: true })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "ProviderAccountError", message });
      }),
      false,
      {
        claudeHomePath: NodePath.join(
          root,
          "state/userdata/fork/provider-accounts/claude/old-store",
        ),
      },
    ),
  );
  // H3: an unfinished journal locks Claude credential operations, list() only warns, and
  // recovery is retried on the next mutation once the cause is repaired.
  // S7: an unrecoverable journal is abandoned (kept as evidence, no store touched) and the
  // live login is filed by reconcile, instead of locking every Claude operation forever.
  it.effect("abandons an unrecoverable journal and files the live login instead of locking", () => {
    let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        const group = claudeGroup(yield* service.list());
        expect(group.warning).toBeUndefined();
        const files = yield* Effect.promise(() => NodeFSP.readdir(seeded.stateDir));
        expect(files).not.toContain("claude-credential-switch.json");
        expect(
          files.filter((name) => name.startsWith("claude-credential-switch.abandoned-")),
        ).toHaveLength(1);
        // Every store is as the crash left it; the terminal login stays live.
        expect(
          (yield* readJson(NodePath.join(seeded.homes.b!, ".credentials.json"))).claudeAiOauth,
        ).toEqual(seeded.credentials("b").claudeAiOauth);
        expect(
          (yield* readJson(NodePath.join(seeded.activeHome, ".credentials.json"))).claudeAiOauth,
        ).toEqual(seeded.credentials("terminal").claudeAiOauth);
        // Reconcile filed the live login as its own account and signed Default out.
        const filed = group.accounts.find((account) => account.active)!;
        expect(filed).toMatchObject({ kind: "managed", email: "terminal@example.test" });
        expect(group.accounts.find((account) => account.id === seeded.ids.default)).toMatchObject({
          status: "signedOut",
          message: claudeTerminalSignedOutMessage,
        });
        const target = ProviderAccountId.make(seeded.ids.b!);
        const switched = claudeGroup(yield* service.switchAccount({ accountId: target }));
        expect(switched.activeAccountId).toBe(target);
        expect(switched.accounts.find((account) => account.id === filed.id)).toMatchObject({
          status: "ready",
          email: "terminal@example.test",
        });
      }),
      false,
      {
        claudeHomePath: NodePath.join(root, "claude"),
        before: async () => {
          seeded = await seedClaudeStores(["b"]);
          const registry = await createProviderAccountRegistry({ stateDir: seeded.stateDir });
          const source = await registry.ensureClaudeStore(seeded.ids.default!);
          await expect(
            switchClaudeCredentials(
              {
                stateDir: seeded.stateDir,
                managedRoot: NodePath.join(seeded.stateDir, "fork/provider-accounts/claude"),
                activeHome: seeded.activeHome,
                activeConfigPath: NodePath.join(seeded.activeHome, ".claude.json"),
                activeConfigDir: seeded.activeHome,
                sourceStore: source.storePath!,
                sourceAccountId: source.id,
                targetStore: seeded.homes.b!,
                targetAccountId: seeded.ids.b!,
                commit: async () => undefined,
              },
              {
                afterPhase: async (phase) => {
                  if (phase === "prepared") throw new Error("simulated crash");
                },
              },
            ),
          ).rejects.toThrow("simulated crash");
          // A terminal login replaced the identity before recovery could run.
          await NodeFSP.writeFile(
            NodePath.join(seeded.activeHome, ".credentials.json"),
            JSON.stringify(seeded.credentials("terminal")),
          );
          await NodeFSP.writeFile(
            NodePath.join(seeded.activeHome, ".claude.json"),
            JSON.stringify({ oauthAccount: seeded.identity("terminal") }),
          );
        },
      },
    );
  });

  // H5: a Claude home edited in Settings is surfaced and blocks hot switching, like Codex.
  it.effect(
    "refuses hot switching while the Claude config directory differs from the captured one",
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const initial = claudeGroup(yield* service.list());
          const defaultId = initial.activeAccountId!;
          const settings = yield* ServerSettings.ServerSettingsService;
          const current = yield* settings.getSettings;
          yield* settings.updateSettings({
            providerInstances: {
              ...current.providerInstances,
              [claudeId]: {
                ...current.providerInstances[claudeId]!,
                config: { homePath: NodePath.join(root, "claude-moved") },
              },
            },
          });
          const moved = claudeGroup(yield* service.list());
          const message =
            "Claude config directory changed in Settings. Restore it to switch accounts.";
          expect(moved.warning).toBe(message);
          expect(moved.accounts.find((account) => account.active)?.kind).toBe("external");
          expect(
            yield* service.switchAccount({ accountId: defaultId }).pipe(Effect.flip),
          ).toMatchObject({ _tag: "ProviderAccountError", message });
          expect(
            yield* Effect.promise(() =>
              NodeFSP.stat(NodePath.join(root, "claude-moved")).then(
                () => true,
                () => false,
              ),
            ),
          ).toBe(false);
        }),
        false,
        { claudeHomePath: NodePath.join(root, "claude") },
      ),
  );

  // H6 + H10: inactive-store probes run without login overrides and are dropped if the
  // account was checked out while they ran.
  it("strips login overrides from inactive Claude probe environments", () => {
    expect(
      inactiveClaudeProbeEnvironment({
        CLAUDE_SECURESTORAGE_CONFIG_DIR: "/elsewhere",
        CLAUDE_CODE_OAUTH_TOKEN: "token",
        CLAUDE_CONFIG_DIR: "/store",
        PATH: "/bin",
      }),
    ).toEqual({ CLAUDE_CONFIG_DIR: "/store", PATH: "/bin" });
  });

  it.effect("probes inactive Claude stores without token overrides", () => {
    let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
    const environments: NodeJS.ProcessEnv[] = [];
    const probe: Probe = ((input: Parameters<Probe>[0]) => {
      environments.push(input.environment);
      return Effect.succeed({
        checkedAt,
        status: "ready",
        usage: { checkedAt, windows: [] },
      } satisfies AccountUsage);
    }) as unknown as Probe;
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "override-token");
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        yield* service.refreshUsage({ accountIds: [ProviderAccountId.make(seeded.ids.b!)] });
        expect(environments).toHaveLength(1);
        expect(environments[0]).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
        expect(environments[0]).not.toHaveProperty("CLAUDE_SECURESTORAGE_CONFIG_DIR");
        expect(environments[0]).not.toHaveProperty("CLAUDE_CODE_SESSION_ID");
        expect(environments[0]).not.toHaveProperty("CLAUDE_CODE_MESSAGING_TOKEN");
        expect(environments[0]?.CLAUDE_CODE_ENTRYPOINT).toBe("t3-code");
      }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs()))),
      false,
      {
        claudeHomePath: NodePath.join(root, "claude"),
        probe,
        hostEnvironment: {
          CLAUDE_CODE_SESSION_ID: "parent-session",
          CLAUDE_CODE_MESSAGING_TOKEN: "parent-token",
        },
        before: async () => {
          seeded = await seedClaudeStores(["b"]);
        },
      },
    );
  });

  it.effect("starts an inactive Claude account's window in its own store once enabled", () => {
    let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
    const launches: ClaudeWindowPrimeLaunch[] = [];
    let started!: () => void;
    const primed = new Promise<void>((resolve) => {
      started = resolve;
    });
    // Only an explicitly unused session authorizes starting a paid window.
    const probe: Probe = (() => {
      const now = new Date(0).toISOString();
      return Effect.succeed({
        checkedAt: now,
        status: "ready",
        usage: {
          checkedAt: now,
          windows: [
            { id: "five_hour", label: "Session", kind: "session", usedPercent: 0 },
            { id: "seven_day", label: "Weekly", kind: "weekly", usedPercent: 10 },
          ],
        },
      } satisfies AccountUsage);
    }) as unknown as Probe;
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "override-token");
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        expect(claudeGroup(yield* service.list()).windowPrimer).toEqual({ enabled: false });
        const events = yield* Stream.toQueue(service.autoSwitchEvents, { capacity: "unbounded" });
        yield* service.setWindowPrimer({ driver: "claudeAgent", enabled: true });
        yield* Effect.promise(() => primed);
        // The start is recorded after the request, under the account mutation again.
        while (!claudeGroup(yield* service.list()).windowPrimer?.lastPrimedAccountId)
          yield* Queue.take(events);
        const launch = launches[0]!;
        expect(launch.env.CLAUDE_CONFIG_DIR).toBe(seeded.homes.b);
        expect(launch.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
        expect(launch.args).toContain("claude-haiku-4-5-20251001");
        expect(launch.cwd).toBe(
          NodePath.join(root, "state/userdata/fork/provider-accounts/window-primer"),
        );
        const group = claudeGroup(
          yield* service.setWindowPrimer({
            driver: "claudeAgent",
            enabled: false,
          }),
        );
        expect(group.windowPrimer?.enabled).toBe(false);
        expect(group.windowPrimer?.lastPrimedAccountId).toBe(seeded.ids.b);
        expect(launches.every((item) => item.env.CLAUDE_CONFIG_DIR !== seeded.activeHome)).toBe(
          true,
        );
        const { entries } = yield* service.activity({ driver: "claudeAgent" });
        expect(entries.map((entry) => entry.kind)).toEqual([
          "windowPrimer.settingsChanged",
          "window.started",
          "windowPrimer.settingsChanged",
        ]);
        expect(entries[1]).toMatchObject({
          accountId: seeded.ids.b,
          labels: { account: "b" },
          outcome: "ok",
        });
        expect(entries.map((entry) => entry.settings?.enabled)).toEqual([false, undefined, true]);
        const log = yield* Effect.promise(() =>
          NodeFSP.readFile(
            NodePath.join(root, "state/userdata/fork/provider-accounts/activity.jsonl"),
            "utf8",
          ),
        );
        for (const secret of ["override-token", "access-", "refresh-", "claudeAiOauth"])
          expect(log).not.toContain(secret);
      }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs()))),
      false,
      {
        claudeHomePath: NodePath.join(root, "claude"),
        probe,
        runPrime: (launch) => {
          launches.push(launch);
          started();
          return Promise.resolve({ ok: true });
        },
        before: async () => {
          seeded = await seedClaudeStores(["b"]);
        },
      },
    );
  });

  // S8: a switch waits for an in-flight probe of its source or target, so a probe never
  // reads a store while its credentials move; the probe's result lands before the switch.
  it.effect("a switch waits for an in-flight probe of its target account", () => {
    let gate: Deferred.Deferred<void>;
    let started: Deferred.Deferred<void>;
    const order: string[] = [];
    const probe: Probe = (() =>
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(gate);
        order.push("probe finished");
        return {
          checkedAt,
          status: "ready",
          usage: {
            checkedAt,
            windows: [{ id: "s", label: "5h", kind: "session", usedPercent: 42 }],
          },
        } satisfies AccountUsage;
      })) as unknown as Probe;
    return run(
      Effect.gen(function* () {
        gate = yield* Deferred.make<void>();
        started = yield* Deferred.make<void>();
        const service = yield* ProviderAccountsService;
        const refreshing = yield* service
          .refreshUsage({ accountIds: [seeded!.id], force: true })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(started);
        const switching = yield* service.switchAccount({ accountId: seeded!.id }).pipe(
          Effect.tap(() => Effect.sync(() => order.push("switched"))),
          Effect.forkScoped,
        );
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(refreshing);
        yield* Fiber.join(switching);
        expect(order).toEqual(["probe finished", "switched"]);
        const active = (yield* service.list()).groups
          .flatMap((group) => group.accounts)
          .find((account) => account.id === seeded!.id)!;
        expect(active.active).toBe(true);
      }),
      true,
      { probe },
    );
  });

  // H9: a terminal login as an already-saved account reuses its store instead of creating one.
  it.effect("files a terminal login into the matching saved account's store", () => {
    let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        const before = claudeGroup(yield* service.list());
        expect(before.accounts).toHaveLength(3);
        const switched = claudeGroup(
          yield* service.switchAccount({ accountId: ProviderAccountId.make(seeded.ids.b!) }),
        );
        expect(switched.accounts).toHaveLength(3);
        expect(switched.activeAccountId).toBe(seeded.ids.b);
        expect(switched.accounts.find((account) => account.id === seeded.ids.c)).toMatchObject({
          status: "ready",
          active: false,
          email: "c@example.test",
        });
        expect(
          switched.accounts.find((account) => account.id === seeded.ids.default),
        ).toMatchObject({ status: "signedOut", message: claudeTerminalSignedOutMessage });
        expect(
          (yield* readJson(NodePath.join(seeded.homes.c!, ".credentials.json"))).claudeAiOauth,
        ).toEqual(seeded.credentials("c-live").claudeAiOauth);
        expect(
          (yield* readJson(NodePath.join(seeded.activeHome, ".credentials.json"))).claudeAiOauth,
        ).toEqual(seeded.credentials("b").claudeAiOauth);
      }),
      false,
      {
        claudeHomePath: NodePath.join(root, "claude"),
        before: async () => {
          seeded = await seedClaudeStores(["b", "c"]);
          // The user ran `claude auth login` as C in a terminal: a fresh lineage for C.
          await NodeFSP.writeFile(
            NodePath.join(seeded.activeHome, ".credentials.json"),
            JSON.stringify(seeded.credentials("c-live")),
          );
          await NodeFSP.writeFile(
            NodePath.join(seeded.activeHome, ".claude.json"),
            JSON.stringify({ oauthAccount: seeded.identity("c") }),
          );
        },
      },
    );
  });

  // H11: the switch returns once credentials moved; the provider snapshot refresh is forked.
  it.effect("returns from a hot switch before the provider snapshot refresh completes", () => {
    let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
    let gate: Deferred.Deferred<void>;
    return run(
      Effect.gen(function* () {
        gate = yield* Deferred.make<void>();
        const service = yield* ProviderAccountsService;
        const switched = claudeGroup(
          yield* service.switchAccount({ accountId: ProviderAccountId.make(seeded.ids.b!) }),
        );
        expect(switched.activeAccountId).toBe(seeded.ids.b);
        expect(yield* Deferred.isDone(gate)).toBe(false);
        yield* Deferred.succeed(gate, undefined);
      }),
      false,
      {
        claudeHomePath: NodePath.join(root, "claude"),
        refreshInstance: () => Deferred.await(gate).pipe(Effect.as([provider])),
        before: async () => {
          seeded = await seedClaudeStores(["b"]);
        },
      },
    );
  });

  /**
   * The Claude instance caches its capabilities probe (identity and limits) per config home,
   * which a hot switch doesn't change. This registry behaves like it: a refresh re-reads the
   * active home's identity only after the instance's caches were invalidated. Runtime
   * rate-limit events patch the published limits and keep its identity.
   */
  const makeLiveClaudeRegistry = (
    activeHome: string,
    usage: Map<string, ServerProvider["usageLimits"]>,
  ) => {
    // Created with the provider layer, before the service subscribes.
    let changes: PubSub.PubSub<ReadonlyArray<ServerProvider>>;
    let refreshed: Queue.Queue<string>;
    const live = {
      cachedEmail: undefined as string | undefined,
      snapshot: undefined as ServerProvider | undefined,
      sequence: 0,
      /** The probe's usage request fails: like the real instance, it keeps the old windows. */
      usageFails: false,
    };
    const all = () => [provider, ...(live.snapshot ? [live.snapshot] : [])];
    const stamp = () => new Date(Date.parse(checkedAt) + ++live.sequence * 1_000).toISOString();
    const publish = Effect.suspend(() => PubSub.publish(changes, all())).pipe(Effect.asVoid);
    const refreshClaude = Effect.gen(function* () {
      if (live.cachedEmail === undefined) {
        const config = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(activeHome, ".claude.json"), "utf8"),
        );
        live.cachedEmail = JSON.parse(config).oauthAccount.emailAddress as string;
      }
      const at = stamp();
      const limits = usage.get(live.cachedEmail);
      const retained = live.usageFails ? live.snapshot?.usageLimits : undefined;
      live.snapshot = decodeProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated", email: live.cachedEmail, label: "Claude Max" },
        checkedAt: at,
        models: [],
        ...(retained
          ? { usageLimits: retained }
          : limits
            ? { usageLimits: { ...limits, checkedAt: at } }
            : {}),
      });
      yield* publish;
      yield* Queue.offer(refreshed, live.cachedEmail);
      return all();
    });
    const registry = Effect.gen(function* () {
      changes = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
      refreshed = yield* Queue.unbounded<string>();
      return {
        getProviders: Effect.sync(all),
        refreshInstance: (instanceId: ProviderInstanceId) =>
          instanceId === claudeId ? refreshClaude : Effect.sync(all),
        streamChanges: Stream.fromPubSub(changes),
      } satisfies Partial<ProviderRegistry["Service"]>;
    });
    return {
      registry,
      /** Receipt of each Claude refresh: the identity it published. */
      nextRefresh: Effect.suspend(() => Queue.take(refreshed)),
      refreshClaude,
      invalidate: Effect.sync(() => {
        live.cachedEmail = undefined;
      }),
      snapshotNow: () => live.snapshot,
      failUsage: (fails: boolean) =>
        Effect.sync(() => {
          live.usageFails = fails;
        }),
      /** A turn's rate-limit event: new numbers, the snapshot's identity untouched. */
      rateLimit: (windows: NonNullable<ServerProvider["usageLimits"]>["windows"]) =>
        Effect.gen(function* () {
          const snapshot = live.snapshot!;
          live.snapshot = { ...snapshot, usageLimits: { checkedAt: stamp(), windows } };
          yield* publish;
        }),
    };
  };
  const claudeLimits = (sessionUsed: number, weeklyResetsAt: string) => ({
    checkedAt,
    windows: [
      {
        id: "five_hour",
        label: "Session",
        kind: "session" as const,
        usedPercent: sessionUsed,
        resetsAt: "2026-09-23T15:00:00.000Z",
      },
      {
        id: "seven_day",
        label: "Weekly",
        kind: "weekly" as const,
        usedPercent: 30,
        resetsAt: weeklyResetsAt,
      },
    ],
  });

  // The 2026-09-25 incident: a proactive hot switch to marcos re-published the previous
  // account's cached identity, so every later rate-limit event for marcos was treated as a
  // foreign snapshot and dropped. marcos ran into its 5-hour limit with auto-switch watching.
  it.effect(
    "after an automatic hot switch, the new account's rate limits trigger the next switch",
    () => {
      let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
      const usage = new Map([
        ["default@example.test", claudeLimits(20, "2026-09-28T12:00:00.000Z")],
        // b's weekly quota resets first, so auto-switch moves to it proactively.
        ["b@example.test", claudeLimits(0, "2026-09-25T12:00:00.000Z")],
        ["c@example.test", claudeLimits(0, "2026-09-29T12:00:00.000Z")],
      ]);
      const live = makeLiveClaudeRegistry(NodePath.join(root, "claude"), usage);
      const probe: Probe = ((input: { homePath: string }) =>
        Effect.succeed({
          checkedAt,
          status: "ready",
          usage:
            input.homePath === seeded.homes.b
              ? usage.get("b@example.test")
              : usage.get("c@example.test"),
        } satisfies AccountUsage)) as unknown as Probe;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          // The instance probed Default before the switch; its probe cache is warm.
          yield* live.refreshClaude;
          expect(yield* live.nextRefresh).toBe("default@example.test");
          const events = yield* Stream.toQueue(service.autoSwitchEvents, { capacity: "unbounded" });
          const nextSwitch = Effect.gen(function* () {
            for (;;) {
              const event = yield* Queue.take(events);
              if (event._tag === "switched") return event;
            }
          });
          yield* service.setAutoSwitch({ driver: "claudeAgent", enabled: true });
          expect(yield* nextSwitch).toMatchObject({
            toAccountId: seeded.ids.b,
            trigger: "expiring",
          });
          // The switch's own snapshot refresh must describe b, not the cached Default.
          expect(yield* live.nextRefresh).toBe("b@example.test");
          const active = claudeGroup(yield* service.list()).accounts.find(
            (account) => account.active,
          )!;
          expect(active).toMatchObject({ id: seeded.ids.b, email: "b@example.test" });
          expect(active.usage?.windows.map((window) => window.usedPercent)).toEqual([0, 30]);
          // A running turn reports b's 5-hour limit reaching the 20% reserve.
          yield* live.rateLimit(claudeLimits(80, "2026-09-25T12:00:00.000Z").windows);
          expect(yield* nextSwitch).toMatchObject({
            fromAccountId: seeded.ids.b,
            trigger: "session",
          });
        }),
        false,
        {
          claudeHomePath: NodePath.join(root, "claude"),
          probe,
          providerRegistry: live.registry,
          invalidateClaudeCaches: live.invalidate,
          before: async () => {
            seeded = await seedClaudeStores(["b", "c"]);
            const registry = await createProviderAccountRegistry({ stateDir: seeded.stateDir });
            for (const name of ["b", "c"] as const)
              await registry.update(seeded.ids[name]!, {
                lastUsage: {
                  email: `${name}@example.test`,
                  accountUuid: `uuid-${name}`,
                  checkedAt,
                  usage: usage.get(`${name}@example.test`),
                },
              });
          },
        },
      );
    },
  );

  /** Each account's windows reset at its own instants, like real accounts. */
  const accountLimits = (
    sessionUsed: number,
    weeklyUsed: number,
    resets: { session: string; weekly: string },
  ) => ({
    checkedAt,
    windows: [
      {
        id: "five_hour",
        label: "Session",
        kind: "session" as const,
        usedPercent: sessionUsed,
        resetsAt: resets.session,
      },
      {
        id: "seven_day",
        label: "Weekly",
        kind: "weekly" as const,
        usedPercent: weeklyUsed,
        resetsAt: resets.weekly,
      },
    ],
  });
  const resetsOf = {
    default: { session: "2026-09-23T14:00:00.000Z", weekly: "2026-09-28T12:00:00.000Z" },
    b: { session: "2026-09-23T15:30:00.000Z", weekly: "2026-09-29T09:00:00.000Z" },
    c: { session: "2026-09-23T16:10:00.000Z", weekly: "2026-09-30T07:00:00.000Z" },
  };
  const sessionUsed = (usage: ServerProvider["usageLimits"] | undefined) =>
    usage?.windows.find((window) => window.id === "five_hour")?.usedPercent;

  // The 2026-09-27 incident: Default ran out, auto-switch moved to b. The switch's own probe
  // lost its usage request and kept Default's windows under b's identity, and turns still on
  // Default's token kept reporting Default's limits. b showed 0% left, auto-switch moved on
  // again five seconds later, and the switch-away filed Default's numbers under b.
  it.effect(
    "after a hot switch, the previous account's usage never labels, moves or is filed as the new one",
    () => {
      let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
      const usage = new Map([
        ["default@example.test", accountLimits(100, 40, resetsOf.default)],
        ["b@example.test", accountLimits(10, 20, resetsOf.b)],
        ["c@example.test", accountLimits(50, 30, resetsOf.c)],
      ]);
      const live = makeLiveClaudeRegistry(NodePath.join(root, "claude"), usage);
      const probe: Probe = ((input: { homePath: string }) =>
        Effect.succeed({
          checkedAt,
          status: "ready",
          usage:
            input.homePath === seeded.homes.b
              ? usage.get("b@example.test")
              : usage.get("c@example.test"),
        } satisfies AccountUsage)) as unknown as Probe;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const stored = (id: string) =>
            Effect.promise(async () => {
              const registry = await createProviderAccountRegistry({ stateDir: seeded.stateDir });
              return (await registry.get(id)).lastUsage?.usage;
            });
          const activeAccount = Effect.gen(function* () {
            return claudeGroup(yield* service.list()).accounts.find((account) => account.active)!;
          });
          yield* live.refreshClaude;
          expect(yield* live.nextRefresh).toBe("default@example.test");
          const events = yield* Stream.toQueue(service.autoSwitchEvents, { capacity: "unbounded" });
          const nextSwitch = Effect.gen(function* () {
            for (;;) {
              const event = yield* Queue.take(events);
              if (event._tag === "switched") return event;
            }
          });
          // The switch's own probe will lose its usage request.
          yield* live.failUsage(true);
          yield* service.setAutoSwitch({ driver: "claudeAgent", enabled: true });
          expect(yield* nextSwitch).toMatchObject({
            fromAccountId: seeded.ids.default,
            toAccountId: seeded.ids.b,
          });
          expect(yield* live.nextRefresh).toBe("b@example.test");
          // b's identity, Default's retained windows: b keeps its own saved numbers.
          expect(sessionUsed(live.snapshotNow()?.usageLimits)).toBe(100);
          let active = yield* activeAccount;
          expect(active).toMatchObject({ id: seeded.ids.b, usagePending: true });
          expect(sessionUsed(active.usage)).toBe(10);
          // A turn still on Default's token reports Default's limits.
          yield* live.rateLimit(accountLimits(100, 41, resetsOf.default).windows);
          active = yield* activeAccount;
          expect(active).toMatchObject({ id: seeded.ids.b, usagePending: true });
          expect(sessionUsed(active.usage)).toBe(10);
          expect(sessionUsed(yield* stored(seeded.ids.b!))).toBe(10);

          // A probe that measured b verifies it.
          yield* live.failUsage(false);
          yield* live.refreshClaude;
          expect(yield* live.nextRefresh).toBe("b@example.test");
          active = yield* activeAccount;
          expect(active.usagePending).toBeUndefined();
          expect(sessionUsed(active.usage)).toBe(10);
          // Default's token still reports after the verification: b keeps its accepted numbers.
          yield* live.rateLimit(accountLimits(100, 41, resetsOf.default).windows);
          active = yield* activeAccount;
          expect(active.usagePending).toBe(true);
          expect(sessionUsed(active.usage)).toBe(10);

          // b's own turn reports its limit running low: that one counts and moves on.
          yield* live.rateLimit(accountLimits(95, 21, resetsOf.b).windows);
          const next = yield* nextSwitch;
          // Never the cascade on Default's 0% left.
          expect(next).toMatchObject({ fromAccountId: seeded.ids.b, toAccountId: seeded.ids.c });
          expect(next.reason).toContain("b has 5% of its 5-hour limit left");
          // The switch-away filed b's own verified numbers, never Default's.
          const filed = yield* stored(seeded.ids.b!);
          expect(sessionUsed(filed)).toBe(95);
          expect(filed?.windows.find((window) => window.id === "five_hour")?.resetsAt).toBe(
            resetsOf.b.session,
          );
        }),
        false,
        {
          claudeHomePath: NodePath.join(root, "claude"),
          probe,
          providerRegistry: live.registry,
          invalidateClaudeCaches: live.invalidate,
          before: async () => {
            seeded = await seedClaudeStores(["b", "c"]);
            const registry = await createProviderAccountRegistry({ stateDir: seeded.stateDir });
            for (const name of ["b", "c"] as const)
              await registry.update(seeded.ids[name]!, {
                lastUsage: {
                  email: `${name}@example.test`,
                  accountUuid: `uuid-${name}`,
                  checkedAt,
                  usage: usage.get(`${name}@example.test`),
                },
              });
          },
        },
      );
    },
  );

  it.effect("manual refresh after a hot switch never saves retained outgoing usage", () => {
    let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
    const usage = new Map([
      ["default@example.test", accountLimits(100, 40, resetsOf.default)],
      ["b@example.test", accountLimits(10, 20, resetsOf.b)],
    ]);
    const live = makeLiveClaudeRegistry(NodePath.join(root, "claude"), usage);
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        yield* live.refreshClaude;
        expect(yield* live.nextRefresh).toBe("default@example.test");
        yield* live.failUsage(true);
        const id = ProviderAccountId.make(seeded.ids.b!);
        yield* service.switchAccount({ accountId: id });
        expect(yield* live.nextRefresh).toBe("b@example.test");
        yield* live.rateLimit(accountLimits(100, 41, resetsOf.default).windows);
        const refreshed = claudeGroup(
          yield* service.refreshUsage({ accountIds: [id], force: true }),
        );
        expect(yield* live.nextRefresh).toBe("b@example.test");
        const account = refreshed.accounts.find((entry) => entry.id === id)!;
        expect(account.usagePending).toBe(true);
        expect(sessionUsed(account.usage)).toBe(10);
        const registry = yield* Effect.promise(() =>
          createProviderAccountRegistry({ stateDir: seeded.stateDir }),
        );
        const entry = yield* Effect.promise(() => registry.get(id));
        expect(sessionUsed(entry.lastUsage?.usage)).toBe(10);
      }),
      false,
      {
        claudeHomePath: NodePath.join(root, "claude"),
        providerRegistry: live.registry,
        invalidateClaudeCaches: live.invalidate,
        before: async () => {
          seeded = await seedClaudeStores(["b"]);
          const registry = await createProviderAccountRegistry({ stateDir: seeded.stateDir });
          await registry.update(seeded.ids.b!, {
            lastUsage: {
              email: "b@example.test",
              accountUuid: "uuid-b",
              checkedAt,
              usage: usage.get("b@example.test"),
            },
          });
        },
      },
    );
  });

  it.effect("drops a usage probe that reports another account's identity", () => {
    let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
    const probe: Probe = (() =>
      Effect.succeed({
        checkedAt: "2026-09-23T13:00:00.000Z",
        status: "ready",
        email: "someone-else@example.test",
        usage: accountLimits(100, 90, resetsOf.default),
      } satisfies AccountUsage)) as unknown as Probe;
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        const b = ProviderAccountId.make(seeded.ids.b!);
        yield* service.refreshUsage({ accountIds: [b], force: true });
        const registry = yield* Effect.promise(() =>
          createProviderAccountRegistry({ stateDir: seeded.stateDir }),
        );
        const entry = yield* Effect.promise(() => registry.get(b));
        expect(entry.lastUsage).toMatchObject({ email: "b@example.test", checkedAt });
        expect(sessionUsed(entry.lastUsage?.usage)).toBe(10);
      }),
      false,
      {
        claudeHomePath: NodePath.join(root, "claude"),
        probe,
        before: async () => {
          seeded = await seedClaudeStores(["b"]);
          const registry = await createProviderAccountRegistry({ stateDir: seeded.stateDir });
          await registry.update(seeded.ids.b!, {
            lastUsage: {
              email: "b@example.test",
              accountUuid: "uuid-b",
              checkedAt,
              usage: accountLimits(10, 20, resetsOf.b),
            },
          });
        },
      },
    );
  });

  it.effect(
    "recovers a journal before exposing the checked-out account after service restart",
    () => {
      let targetId: string;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const group = (yield* service.list()).groups.find(
            (entry) => entry.driver === "claudeAgent",
          )!;
          expect(group.activeAccountId).toBe(targetId);
          const config = yield* ServerConfig.ServerConfig;
          const persisted = yield* Effect.promise(() =>
            createProviderAccountRegistry({ stateDir: config.stateDir }),
          );
          const target = yield* Effect.promise(() => persisted.get(targetId));
          const credentials = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(target.homePath, ".credentials.json"), "utf8"),
          );
          expect(JSON.parse(credentials).claudeAiOauth).toBeUndefined();
        }),
        false,
        {
          claudeHomePath: NodePath.join(root, "claude"),
          before: async () => {
            const stateDir = NodePath.join(root, "state/userdata");
            const activeHome = NodePath.join(root, "claude");
            const registry = await createProviderAccountRegistry({ stateDir });
            const group = await registry.list("claudeAgent", activeHome, activeHome, activeHome);
            const source = await registry.ensureClaudeStore(group.activeAccountId);
            const target = await registry.createManaged({
              driver: "claudeAgent",
              label: "Recover target",
              sharedHomePath: activeHome,
            });
            targetId = target.id;
            await registry.update(target.id, { status: "ready" });
            for (const [home, email] of [
              [activeHome, "source@example.test"],
              [target.homePath, "target@example.test"],
            ]) {
              await NodeFSP.writeFile(
                NodePath.join(home!, ".credentials.json"),
                JSON.stringify({ claudeAiOauth: { accessToken: `fake-${email}` } }),
              );
              await NodeFSP.writeFile(
                NodePath.join(home!, ".claude.json"),
                JSON.stringify({ oauthAccount: { emailAddress: email } }),
              );
            }
            await expect(
              switchClaudeCredentials(
                {
                  stateDir,
                  managedRoot: NodePath.join(stateDir, "fork/provider-accounts/claude"),
                  activeHome,
                  activeConfigPath: NodePath.join(activeHome, ".claude.json"),
                  activeConfigDir: activeHome,
                  sourceStore: source.storePath!,
                  sourceAccountId: source.id,
                  targetStore: target.homePath,
                  targetAccountId: target.id,
                  commit: async () => {
                    throw new Error("commit must not run before fault");
                  },
                },
                {
                  afterPhase: async (phase) => {
                    if (phase === "source-saved") throw new Error("simulated crash");
                  },
                },
              ),
            ).rejects.toThrow("simulated crash");
          },
        },
      );
    },
  );

  // S14: the snapshot's next allowed check includes the shared probe budget.
  it.effect("reports the shared probe budget as the next allowed check", () => {
    const probe: Probe = (() =>
      Effect.succeed({
        checkedAt,
        status: "ready",
        usage: { checkedAt, windows: [{ id: "s", label: "5h", kind: "session", usedPercent: 5 }] },
      } satisfies AccountUsage)) as unknown as Probe;
    return run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        const codex = (yield* service.refreshUsage({ force: true })).groups.find(
          (group) => group.driver === "codex",
        )!;
        const inactive = codex.accounts.filter((account) => !account.active);
        expect(inactive).toHaveLength(7);
        const skipped = inactive.filter((account) => !account.usage);
        expect(skipped).toHaveLength(3);
        // Four attempts at t=0 fill the five-minute budget.
        for (const account of skipped)
          expect(account.usageRefresh).toEqual({
            nextAllowedAt: new Date(5 * 60_000).toISOString(),
            rateLimited: false,
          });
      }),
      false,
      {
        probe,
        before: async () => {
          const registry = await createProviderAccountRegistry({
            stateDir: NodePath.join(root, "state/userdata"),
          });
          await registry.list("codex", "", NodePath.join(root, "codex"));
          for (let index = 0; index < 7; index++) {
            const entry = await registry.createManaged({
              driver: "codex",
              label: `Codex ${index}`,
              sharedHomePath: NodePath.join(root, "codex"),
            });
            await registry.update(entry.id, {
              status: "ready",
              lastUsage: { email: `codex-${index}@example.test`, checkedAt },
            });
          }
        },
      },
    );
  });

  // S9: a Codex team seat and a personal plan under one email are different accounts.
  it.effect("tells Codex workspaces under one email apart when signing in", () => {
    let callbacks: ProviderAccountLoginOptions;
    return run(
      Effect.gen(function* () {
        yield* ProviderAccountsService;
        const personal = yield* Effect.promise(() =>
          callbacks.prepare({ driver: "codex", label: "Personal" }),
        );
        expect(
          yield* Effect.promise(() =>
            callbacks.complete(personal, { email: "me@example.test", workspaceId: "ws-personal" }),
          ),
        ).toBeUndefined();
        const again = yield* Effect.promise(() =>
          callbacks.prepare({ driver: "codex", label: "Again" }),
        );
        expect(
          yield* Effect.promise(() =>
            callbacks.complete(again, { email: "me@example.test", workspaceId: "ws-team" }),
          ),
        ).toEqual({ message: "You're already signed in with me@example.test as Team." });
      }),
      false,
      {
        login: (options) => {
          callbacks = options;
          return new ProviderAccountLogin(options);
        },
        before: async () => {
          const registry = await createProviderAccountRegistry({
            stateDir: NodePath.join(root, "state/userdata"),
          });
          await registry.list("codex", "", NodePath.join(root, "codex"));
          const team = await registry.createManaged({
            driver: "codex",
            label: "Team",
            sharedHomePath: NodePath.join(root, "codex"),
          });
          await registry.update(team.id, {
            status: "ready",
            lastUsage: { email: "me@example.test", workspaceId: "ws-team", checkedAt },
          });
        },
      },
    );
  });

  // S10: sign-in errors keep their safe message instead of a generic storage failure.
  it.effect("passes sign-in code errors through with their own message", () =>
    run(
      Effect.gen(function* () {
        const service = yield* ProviderAccountsService;
        expect(
          yield* service
            .submitLoginCode("owner", { loginId: "missing", code: "code" })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "ProviderAccountError", message: "Sign-in session not found." });
      }),
    ),
  );

  it.effect(
    "preserves account probe backoff when the account becomes active without a fresh verified snapshot",
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const codex = (snapshot: ProviderAccountsSnapshot) =>
            snapshot.groups.find((group) => group.driver === "codex")!;
          const inactive = codex(yield* service.list()).accounts.find(
            (account) => account.id === seeded!.id,
          );
          expect(inactive?.usageRefresh?.rateLimited).toBe(true);
          const switched = codex(yield* service.switchAccount({ accountId: seeded!.id }));
          const active = switched.accounts.find((account) => account.id === seeded!.id)!;
          expect(active.active).toBe(true);
          expect(active.usageRefresh).toEqual(inactive?.usageRefresh);
        }),
        true,
        { backoff: true },
      ),
  );

  it.effect(
    "rejects a new Claude sign-in as the Default identity known only from its live home",
    () => {
      let callbacks: ProviderAccountLoginOptions;
      const activeHome = NodePath.join(root, "claude");
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const before = claudeGroup(yield* service.list());
          // No provider snapshot and nothing captured yet: only the live config knows Default.
          const prepared = yield* Effect.promise(() =>
            callbacks.prepare({ driver: "claudeAgent", label: "Work" }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(prepared.homePath, ".claude.json"),
              JSON.stringify({
                oauthAccount: { emailAddress: "Default@Example.test", accountUuid: "uuid-default" },
              }),
            ),
          );
          const outcome = yield* Effect.promise(() =>
            callbacks.complete(prepared, { email: "Default@Example.test" }),
          );
          expect(outcome).toEqual({
            message: "You're already signed in with Default@Example.test as Default.",
          });
          // Nothing was persisted, so the login's discard path can still remove the pending entry.
          yield* Effect.promise(() => callbacks.cleanup(prepared));
          const after = claudeGroup(yield* service.list());
          expect(after.accounts.map((account) => account.id)).toEqual(
            before.accounts.map((account) => account.id),
          );
          expect(after.activeAccountId).toBe(before.activeAccountId);
        }),
        false,
        {
          claudeHomePath: activeHome,
          before: async () => {
            await NodeFSP.mkdir(activeHome, { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(activeHome, ".claude.json"),
              JSON.stringify({
                oauthAccount: { emailAddress: "default@example.test", accountUuid: "uuid-default" },
              }),
            );
          },
          login: (options) => {
            callbacks = options;
            return new ProviderAccountLogin(options);
          },
        },
      );
    },
  );

  it.effect(
    "flags an existing duplicate and removes it while active without moving credentials",
    () => {
      let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
      const loggedOut: string[] = [];
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const dup = ProviderAccountId.make(seeded.ids.dup!);
          const listed = claudeGroup(yield* service.list());
          expect(listed.accounts.find((account) => account.id === dup)?.duplicateOf).toBe(
            seeded.ids.default,
          );
          expect(
            listed.accounts.find((account) => account.id === seeded.ids.default)?.duplicateOf,
          ).toBeUndefined();
          expect(
            listed.accounts.find((account) => account.id === seeded.ids.other)?.duplicateOf,
          ).toBeUndefined();
          const switched = claudeGroup(yield* service.switchAccount({ accountId: dup }));
          expect(switched.activeAccountId).toBe(dup);
          expect(switched.accounts.find((account) => account.id === dup)?.duplicateOf).toBe(
            seeded.ids.default,
          );
          const removed = claudeGroup(yield* service.remove({ accountId: dup }));
          expect(removed.activeAccountId).toBe(seeded.ids.default);
          expect(removed.accounts.some((account) => account.id === dup)).toBe(false);
          expect(removed.accounts.some((account) => account.duplicateOf)).toBe(false);
          expect(loggedOut).toEqual([seeded.homes.dup]);
          // The checked-out token stays in the active home; only the duplicate's store is gone.
          expect(
            (yield* readJson(NodePath.join(seeded.activeHome, ".credentials.json"))).claudeAiOauth,
          ).toEqual(seeded.credentials("dup").claudeAiOauth);
          expect(
            yield* Effect.promise(() =>
              NodeFSP.stat(seeded.homes.dup!).then(
                () => true,
                () => false,
              ),
            ),
          ).toBe(false);
          // The kept account keeps working: switching away files the live token into its store.
          const away = claudeGroup(
            yield* service.switchAccount({ accountId: ProviderAccountId.make(seeded.ids.other!) }),
          );
          expect(away.activeAccountId).toBe(seeded.ids.other);
          const defaultStore = (yield* service.list()).groups
            .flatMap((group) => group.accounts)
            .find((account) => account.id === seeded.ids.default);
          expect(defaultStore).toMatchObject({ status: "ready", email: "default@example.test" });
        }),
        false,
        {
          claudeHomePath: NodePath.join(root, "claude"),
          before: async () => {
            seeded = await seedClaudeStores(["dup", "other"]);
            // `dup` was signed in as the Default identity before duplicates were rejected.
            const registry = await createProviderAccountRegistry({ stateDir: seeded.stateDir });
            await registry.update(seeded.ids.dup!, {
              lastUsage: { email: "default@example.test", accountUuid: "uuid-default", checkedAt },
            });
            await NodeFSP.writeFile(
              NodePath.join(seeded.homes.dup!, ".claude.json"),
              JSON.stringify({ oauthAccount: seeded.identity("default") }),
            );
          },
          login: (options) => {
            const login = new ProviderAccountLogin(options);
            login.logout = async (account) => {
              loggedOut.push(account.homePath);
            };
            return login;
          },
        },
      );
    },
  );

  describe("activity log", () => {
    const codexGroup = (snapshot: ProviderAccountsSnapshot) =>
      snapshot.groups.find((group) => group.driver === "codex")!;
    const activityFile = () =>
      NodePath.join(root, "state/userdata/fork/provider-accounts/activity.jsonl");

    it.effect("records each account action once, at its commit, without secrets", () => {
      let callbacks: ProviderAccountLoginOptions;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const events = yield* Stream.toQueue(service.autoSwitchEvents, { capacity: "unbounded" });
          const other = seeded!.id;
          const defaultId = codexGroup(yield* service.list()).accounts.find(
            (account) => account.kind === "default",
          )!.id;
          yield* service.rename({ accountId: other, label: "Work" });
          // Unchanged values are not activity.
          yield* service.rename({ accountId: other, label: "Work" });
          yield* service.setAutoSwitchExcluded({ accountId: other, excluded: true });
          yield* service.setAutoSwitchExcluded({ accountId: other, excluded: true });
          expect(
            codexGroup(yield* service.list()).accounts.find((account) => account.id === other),
          ).toMatchObject({ autoSwitchExcluded: true });
          yield* service.setAutoSwitch({ driver: "codex", enabled: true });
          yield* service.setAutoSwitch({ driver: "codex", enabled: true });
          yield* service.switchAccount({ accountId: other });
          yield* service.setAutoSwitchExcluded({ accountId: other, excluded: false });
          yield* service.switchAccount({ accountId: defaultId });
          const added = yield* Effect.promise(() => callbacks.prepare({ driver: "codex" }));
          yield* Effect.promise(() => callbacks.complete(added, { email: "new@example.test" }));
          const again = yield* Effect.promise(() =>
            callbacks.prepare({ driver: "codex", accountId: other }),
          );
          yield* Effect.promise(() => callbacks.complete(again, { email: "other@example.test" }));
          const rejected = yield* Effect.promise(() => callbacks.prepare({ driver: "codex" }));
          expect(
            yield* Effect.promise(() =>
              callbacks.complete(rejected, { email: "other@example.test" }),
            ),
          ).toMatchObject({ message: expect.stringContaining("already signed in") });
          yield* service.remove({ accountId: other });
          const { entries, nextCursor } = yield* service.activity({ driver: "codex" });
          expect(nextCursor).toBeUndefined();
          expect(entries.map((entry) => entry.kind).toReversed()).toEqual([
            "account.renamed",
            "account.excluded",
            "autoSwitch.settingsChanged",
            "switch.manual",
            "account.included",
            "switch.manual",
            "login.added",
            "login.reauthenticated",
            "login.failed",
            "account.removed",
          ]);
          const [removed, failed, reauthenticated, loginAdded, back, included] = entries;
          expect(entries.at(-1)).toMatchObject({
            accountId: other,
            labels: { from: "Other", to: "Work" },
          });
          expect(entries.at(-3)).toMatchObject({
            settings: {
              enabled: true,
              enabledChanged: true,
              thresholdPercent: 10,
              weeklyThresholdPercent: 2,
            },
          });
          expect(entries.at(-4)).toMatchObject({
            fromAccountId: defaultId,
            toAccountId: other,
            labels: { from: "Default", to: "Work" },
            outcome: "ok",
          });
          expect(included).toMatchObject({ accountId: other, labels: { account: "Work" } });
          expect(back).toMatchObject({ labels: { from: "Work", to: "Default" } });
          expect(loginAdded).toMatchObject({ labels: { account: "new@example.test" } });
          expect(loginAdded).not.toHaveProperty("reason");
          expect(reauthenticated).toMatchObject({ accountId: other, labels: { account: "Work" } });
          expect(failed).toMatchObject({
            labels: { account: "other@example.test", to: "Work" },
            outcome: "failed",
          });
          expect(failed).not.toHaveProperty("accountId");
          expect(removed).toMatchObject({ accountId: other, labels: { account: "Work" } });
          expect((yield* service.activity({ driver: "claudeAgent" })).entries).toEqual([]);
          const page = yield* service.activity({ driver: "codex", limit: 4 });
          expect(page.entries).toEqual(entries.slice(0, 4));
          expect(
            (yield* service.activity({ driver: "codex", before: page.nextCursor! })).entries,
          ).toEqual(entries.slice(4));
          // Open clients hear about every new entry.
          let hints = 0;
          while (hints < entries.length) {
            const event = yield* Queue.take(events);
            if (event._tag === "changed" && event.activity) {
              expect(event.driver).toBe("codex");
              hints++;
            }
          }
          const log = yield* Effect.promise(() => NodeFSP.readFile(activityFile(), "utf8"));
          expect(log).not.toContain("private-value");
          expect((yield* Effect.promise(() => NodeFSP.stat(activityFile()))).mode & 0o777).toBe(
            0o600,
          );
        }),
        true,
        {
          login: (options) => {
            callbacks = options;
            const login = new ProviderAccountLogin(options);
            login.logout = async () => {};
            return login;
          },
        },
      );
    });

    it.effect("logs a failed manual switch as failed", () =>
      run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const error = yield* service.switchAccount({ accountId: seeded!.id }).pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "ProviderAccountError" });
          expect((yield* service.activity({})).entries).toEqual([
            expect.objectContaining({
              kind: "switch.failed",
              toAccountId: seeded!.id,
              labels: expect.objectContaining({ to: "Other", from: "Default" }),
              reason: "Finish signing in before switching accounts.",
              outcome: "failed",
            }),
          ]);
        }),
        true,
        { pending: true },
      ),
    );

    // Activity writes are never awaited by the action; closing the service still lands them.
    it.effect("finishes queued activity writes before the service closes", () =>
      run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          yield* service.rename({ accountId: seeded!.id, label: "Closing" });
        }),
        true,
        {
          // A full log: the rename's append rewrites the file, a slow, durable write.
          before: async () => {
            const log = createProviderAccountActivityLog({
              stateDir: NodePath.join(root, "state/userdata"),
            });
            await log.append(
              {
                driver: "codex",
                kind: "account.removed",
                accountId: ProviderAccountId.make("old"),
                labels: { account: "Old" },
                outcome: "ok",
              },
              0,
            );
            const line = await NodeFSP.readFile(log.filePath, "utf8");
            await NodeFSP.writeFile(log.filePath, line.repeat(ACTIVITY_REWRITE_AT));
          },
        },
      ).pipe(
        Effect.andThen(
          Effect.promise(async () => ({
            log: await NodeFSP.readFile(activityFile(), "utf8"),
            files: await NodeFSP.readdir(NodePath.dirname(activityFile())),
          })),
        ),
        Effect.map(({ log, files }) => {
          expect(log.trim().split("\n")).toHaveLength(ACTIVITY_KEEP);
          expect(log).toContain('"account.renamed"');
          expect(files.filter((file) => file.endsWith(".tmp"))).toEqual([]);
        }),
      ),
    );

    // An interrupted action must not let go of the account mutation (or the service scope)
    // while its storage step still runs underneath.
    it.effect("an interrupted action finishes its storage step first", () => {
      const started = Promise.withResolvers<void>();
      let finished = false;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const removing = yield* service.remove({ accountId: seeded!.id }).pipe(Effect.forkScoped);
          yield* Effect.promise(() => started.promise);
          yield* Fiber.interrupt(removing);
          expect(finished).toBe(true);
          const renamed = yield* service.rename({ accountId: seeded!.id, label: "Kept" });
          expect(
            codexGroup(renamed).accounts.find((account) => account.id === seeded!.id)?.label,
          ).toBe("Kept");
        }),
        true,
        {
          login: (options) => {
            const login = new ProviderAccountLogin(options);
            login.logout = async () => {
              started.resolve();
              await NodeFSP.readFile(activityFile(), "utf8").catch(() => "");
              finished = true;
            };
            return login;
          },
        },
      );
    });

    it.effect("logs a usage rate limit once per backoff period", () => {
      const probe: Probe = (() =>
        Effect.fail(new Error("HTTP 429 Too Many Requests"))) as unknown as Probe;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          yield* service.refreshUsage({ accountIds: [seeded!.id], force: true });
          yield* TestClock.adjust(20 * 60_000);
          yield* service.refreshUsage({ accountIds: [seeded!.id], force: true });
          const { entries } = yield* service.activity({});
          expect(entries).toEqual([
            expect.objectContaining({
              kind: "usage.rateLimited",
              accountId: seeded!.id,
              labels: { account: "Other" },
              reason: expect.stringMatching(/^Retrying in \d+(m|h)/u),
              outcome: "failed",
            }),
          ]);
        }),
        true,
        { probe },
      );
    });

    it.effect("never fails an action when the log can't be written", () =>
      run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          yield* service.list();
          // A directory where the log file should be makes every append fail.
          yield* Effect.promise(() => NodeFSP.mkdir(activityFile(), { recursive: true }));
          const renamed = yield* service.rename({ accountId: seeded!.id, label: "Still works" });
          expect(
            codexGroup(renamed).accounts.find((account) => account.id === seeded!.id)?.label,
          ).toBe("Still works");
        }),
        true,
      ),
    );

    it.effect("logs a window that couldn't start as failed, with a short reason", () => {
      let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
      let attempted!: () => void;
      const tried = new Promise<void>((resolve) => {
        attempted = resolve;
      });
      const probe: Probe = (() => {
        const now = new Date(0).toISOString();
        return Effect.succeed({
          checkedAt: now,
          status: "ready",
          usage: {
            checkedAt: now,
            windows: [
              { id: "five_hour", label: "Session", kind: "session", usedPercent: 0 },
              { id: "seven_day", label: "Weekly", kind: "weekly", usedPercent: 10 },
            ],
          },
        } satisfies AccountUsage);
      }) as unknown as Probe;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const events = yield* Stream.toQueue(service.autoSwitchEvents, { capacity: "unbounded" });
          yield* service.setWindowPrimer({ driver: "claudeAgent", enabled: true });
          yield* Effect.promise(() => tried);
          const failures = () =>
            service
              .activity({ driver: "claudeAgent" })
              .pipe(
                Effect.map(({ entries }) =>
                  entries.filter((entry) => entry.kind === "window.failed"),
                ),
              );
          while ((yield* failures()).length === 0) yield* Queue.take(events);
          expect(yield* failures()).toEqual([
            expect.objectContaining({
              accountId: seeded.ids.b,
              labels: { account: "b" },
              reason: "Signed out",
              outcome: "failed",
            }),
          ]);
        }),
        false,
        {
          claudeHomePath: NodePath.join(root, "claude"),
          probe,
          runPrime: () => {
            attempted();
            return Promise.resolve({ ok: false, reason: "signedOut" });
          },
          before: async () => {
            seeded = await seedClaudeStores(["b"]);
          },
        },
      );
    });
  });

  describe("terminal Claude logins", () => {
    const readCredentials = (home: string) =>
      Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(home, ".credentials.json"), "utf8").then(
          (text) => JSON.parse(text),
          () => ({}),
        ),
      );
    const storedEntry = (stateDir: string, id: string) =>
      Effect.promise(async () => (await createProviderAccountRegistry({ stateDir })).get(id));
    /** `claude auth login` in a terminal: a new lineage and identity in the active home. */
    const terminalLogin = async (
      seeded: Awaited<ReturnType<typeof seedClaudeStores>>,
      name: string,
    ) => {
      await NodeFSP.writeFile(
        NodePath.join(seeded.activeHome, ".credentials.json"),
        JSON.stringify(seeded.credentials(`${name}-live`)),
      );
      await NodeFSP.writeFile(
        NodePath.join(seeded.activeHome, ".claude.json"),
        JSON.stringify({ oauthAccount: seeded.identity(name) }),
      );
    };

    it.effect("moves the selection to the saved account a terminal login signed in to", () => {
      let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const group = claudeGroup(yield* service.list());
          expect(group.activeAccountId).toBe(seeded.ids.c);
          expect(group.accounts.find((account) => account.id === seeded.ids.default)).toMatchObject(
            {
              active: false,
              status: "signedOut",
              message: claudeTerminalSignedOutMessage,
              email: "default@example.test",
            },
          );
          expect(group.accounts.find((account) => account.id === seeded.ids.c)).toMatchObject({
            active: true,
            email: "c@example.test",
          });
          expect(group.accounts.some((account) => account.duplicateOf)).toBe(false);
          // Neither entry took the other's identity.
          expect(
            (yield* storedEntry(seeded.stateDir, seeded.ids.default!)).lastUsage,
          ).toMatchObject({ email: "default@example.test", accountUuid: "uuid-default" });
          expect((yield* storedEntry(seeded.stateDir, seeded.ids.c!)).lastUsage).toMatchObject({
            email: "c@example.test",
            accountUuid: "uuid-c",
          });
          // No credential moved: the live login stays active, C's stale copy stays in its store.
          expect((yield* readCredentials(seeded.activeHome)).claudeAiOauth).toEqual(
            seeded.credentials("c-live").claudeAiOauth,
          );
          expect((yield* readCredentials(seeded.homes.c!)).claudeAiOauth).toEqual(
            seeded.credentials("c").claudeAiOauth,
          );
          yield* service.list();
          expect((yield* service.activity({})).entries).toEqual([
            expect.objectContaining({
              kind: "terminal.login",
              fromAccountId: seeded.ids.default,
              toAccountId: seeded.ids.c,
              labels: { from: "Default", to: "c" },
              outcome: "ok",
            }),
          ]);
        }),
        false,
        {
          claudeHomePath: NodePath.join(root, "claude"),
          before: async () => {
            seeded = await seedClaudeStores(["b", "c"]);
            await terminalLogin(seeded, "c");
          },
        },
      );
    });

    it.effect("saves a terminal login to an unknown account as a new active account", () => {
      let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const group = claudeGroup(yield* service.list());
          expect(group.accounts).toHaveLength(3);
          const created = group.accounts.find((account) => account.label === "new@example.test")!;
          expect(created).toMatchObject({
            kind: "managed",
            active: true,
            status: "ready",
            email: "new@example.test",
          });
          expect(group.activeAccountId).toBe(created.id);
          expect(group.accounts.find((account) => account.id === seeded.ids.default)).toMatchObject(
            { status: "signedOut", message: claudeTerminalSignedOutMessage },
          );
          const entry = yield* storedEntry(seeded.stateDir, created.id);
          expect(entry.lastUsage).toMatchObject({
            email: "new@example.test",
            accountUuid: "uuid-new",
          });
          // Its store is allocated and checked out: the live token is still only in the active home.
          expect(entry.storePath).toBe(entry.homePath);
          expect((yield* readCredentials(entry.homePath)).claudeAiOauth).toBeUndefined();
          expect((yield* readCredentials(seeded.activeHome)).claudeAiOauth).toEqual(
            seeded.credentials("new-live").claudeAiOauth,
          );
          // Switching away files the live token into the new account's own store.
          const switched = claudeGroup(
            yield* service.switchAccount({ accountId: ProviderAccountId.make(seeded.ids.b!) }),
          );
          expect(switched.activeAccountId).toBe(seeded.ids.b);
          expect(switched.accounts.find((account) => account.id === created.id)).toMatchObject({
            status: "ready",
            email: "new@example.test",
          });
          expect((yield* readCredentials(entry.homePath)).claudeAiOauth).toEqual(
            seeded.credentials("new-live").claudeAiOauth,
          );
          const { entries } = yield* service.activity({ driver: "claudeAgent" });
          expect(entries.map((item) => item.kind)).toEqual(["switch.manual", "terminal.login"]);
          expect(entries[1]).toMatchObject({
            toAccountId: created.id,
            labels: { from: "Default", to: "new@example.test" },
            created: true,
          });
          expect(entries[0]).toMatchObject({
            fromAccountId: created.id,
            toAccountId: seeded.ids.b,
            labels: { from: "new@example.test", to: "b" },
          });
        }),
        false,
        {
          claudeHomePath: NodePath.join(root, "claude"),
          before: async () => {
            seeded = await seedClaudeStores(["b"]);
            await terminalLogin(seeded, "new");
          },
        },
      );
    });

    it.effect("never lends a snapshot of another identity to the active account", () => {
      let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
      const foreign = decodeProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated", email: "someone@example.test", label: "Claude Max" },
        checkedAt,
        models: [],
        usageLimits: {
          checkedAt,
          windows: [{ id: "session", label: "5h", kind: "session", usedPercent: 99 }],
        },
      });
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const active = claudeGroup(yield* service.list()).accounts.find(
            (account) => account.active,
          )!;
          expect(active).toMatchObject({ id: seeded.ids.default, email: "default@example.test" });
          expect(active.plan).toBeUndefined();
          expect(active.usage).toBeUndefined();
          yield* service.switchAccount({ accountId: ProviderAccountId.make(seeded.ids.b!) });
          const saved = yield* storedEntry(seeded.stateDir, seeded.ids.default!);
          expect(saved.lastUsage).toMatchObject({
            email: "default@example.test",
            accountUuid: "uuid-default",
          });
          expect(saved.lastUsage?.plan).toBeUndefined();
          expect(saved.lastUsage?.usage).toBeUndefined();
        }),
        false,
        {
          claudeHomePath: NodePath.join(root, "claude"),
          providers: [foreign],
          before: async () => {
            seeded = await seedClaudeStores(["b"]);
          },
        },
      );
    });

    it.effect(
      "repairs an active entry that took another account's identity: flags, removes, re-adds",
      () => {
        let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
        let callbacks: ProviderAccountLoginOptions;
        const loggedOut: string[] = [];
        return run(
          Effect.gen(function* () {
            const service = yield* ProviderAccountsService;
            const marius = ProviderAccountId.make(seeded.ids.marius!);
            const group = claudeGroup(yield* service.list());
            // The Default owns the live identity; the corrupted copy is inactive and flagged.
            expect(group.activeAccountId).toBe(seeded.ids.default);
            expect(group.accounts.find((account) => account.id === marius)).toMatchObject({
              active: false,
              status: "signedOut",
              duplicateOf: seeded.ids.default,
            });
            expect((yield* readCredentials(seeded.activeHome)).claudeAiOauth).toEqual(
              seeded.credentials("default-live").claudeAiOauth,
            );
            const removed = claudeGroup(yield* service.remove({ accountId: marius }));
            expect(removed.accounts.some((account) => account.id === marius)).toBe(false);
            expect(removed.activeAccountId).toBe(seeded.ids.default);
            expect(loggedOut).toEqual([seeded.homes.marius]);
            // Signing in to the real account again is a new account, not a duplicate.
            const prepared = yield* Effect.promise(() =>
              callbacks.prepare({ driver: "claudeAgent" }),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(prepared.homePath, ".claude.json"),
                JSON.stringify({ oauthAccount: seeded.identity("marius") }),
              ),
            );
            const outcome = yield* Effect.promise(() =>
              callbacks.complete(prepared, { email: "marius@example.test" }),
            );
            expect(outcome).toBeUndefined();
            const readded = claudeGroup(yield* service.list()).accounts.find(
              (account) => account.id === prepared.accountId,
            );
            expect(readded).toMatchObject({
              label: "marius@example.test",
              status: "ready",
              email: "marius@example.test",
            });
            expect(readded?.duplicateOf).toBeUndefined();
          }),
          false,
          {
            claudeHomePath: NodePath.join(root, "claude"),
            before: async () => {
              seeded = await seedClaudeStores(["marius"]);
              const registry = await createProviderAccountRegistry({ stateDir: seeded.stateDir });
              // Default was switched away earlier: its store holds an older copy of its token.
              const store = await registry.ensureClaudeStore(seeded.ids.default!);
              await NodeFSP.writeFile(
                NodePath.join(store.storePath!, ".credentials.json"),
                JSON.stringify(seeded.credentials("default")),
              );
              await NodeFSP.writeFile(
                NodePath.join(store.storePath!, ".claude.json"),
                JSON.stringify({ oauthAccount: seeded.identity("default") }),
              );
              // marius was active (store checked out) when a terminal login as Default replaced
              // its token, and an old build wrote the live email into its entry.
              await NodeFSP.writeFile(
                NodePath.join(seeded.homes.marius!, ".credentials.json"),
                "{}",
              );
              await registry.setClaudeActiveAccount(seeded.ids.marius!);
              await registry.update(seeded.ids.marius!, {
                lastUsage: { email: "default@example.test", checkedAt },
              });
              await terminalLogin(seeded, "default");
            },
            login: (options) => {
              callbacks = options;
              const login = new ProviderAccountLogin(options);
              login.logout = async (account) => {
                loggedOut.push(account.homePath);
              };
              return login;
            },
          },
        );
      },
    );

    // S1: the account a terminal login replaced leaves with its own (empty) store, so it never
    // signs in or gets probed through the active home.
    it.effect("gives the replaced Default its own store for sign-in and probes", () => {
      let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
      let callbacks: ProviderAccountLoginOptions;
      const probed: string[] = [];
      const probe: Probe = ((input: Parameters<Probe>[0]) => {
        probed.push(input.homePath);
        return Effect.succeed({ checkedAt, status: "signedOut" } satisfies AccountUsage);
      }) as unknown as Probe;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const group = claudeGroup(yield* service.list());
          expect(group.accounts.find((account) => account.id === seeded.ids.default)?.active).toBe(
            false,
          );
          const entry = yield* storedEntry(seeded.stateDir, seeded.ids.default!);
          expect(entry.storePath).toBeDefined();
          expect(entry.storePath).not.toBe(seeded.activeHome);
          expect((yield* readCredentials(entry.storePath!)).claudeAiOauth).toBeUndefined();
          const prepared = yield* Effect.promise(() =>
            callbacks.prepare({ driver: "claudeAgent", accountId: seeded.ids.default! }),
          );
          expect(prepared.homePath).toBe(entry.storePath);
          expect(prepared.claudeActive).toBeUndefined();
          yield* service.refreshUsage({ force: true });
          expect(probed).toContain(entry.storePath);
          expect(probed).not.toContain(seeded.activeHome);
        }),
        false,
        {
          claudeHomePath: NodePath.join(root, "claude"),
          probe,
          login: (options) => {
            callbacks = options;
            return new ProviderAccountLogin(options);
          },
          before: async () => {
            seeded = await seedClaudeStores(["b"]);
            await terminalLogin(seeded, "new");
          },
        },
      );
    });

    // S2: a terminal logout marks the active account signed out; it never becomes an account.
    it.effect("signs the active account out after a terminal logout and switches away", () => {
      let seeded: Awaited<ReturnType<typeof seedClaudeStores>>;
      let updates!: PubSub.PubSub<readonly ServerProvider[]>;
      const logout = () =>
        Effect.promise(async () => {
          await NodeFSP.writeFile(NodePath.join(seeded.activeHome, ".credentials.json"), "{}");
          await NodeFSP.writeFile(NodePath.join(seeded.activeHome, ".claude.json"), "{}");
        });
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const defaultOf = (snapshot: ProviderAccountsSnapshot) =>
            claudeGroup(snapshot).accounts.find((account) => account.id === seeded.ids.default)!;
          yield* logout();
          let group = claudeGroup(yield* service.list());
          expect(group.accounts).toHaveLength(2);
          expect(defaultOf(yield* service.list())).toMatchObject({
            active: true,
            status: "signedOut",
            message: claudeTerminalLogoutMessage,
          });
          // Provider refresh reconciles terminal logins even while list() remains nonblocking.
          const events = yield* Stream.toQueue(service.autoSwitchEvents, { capacity: "unbounded" });
          yield* Effect.promise(() => terminalLogin(seeded, "default"));
          yield* PubSub.publish(updates, [
            decodeProvider({
              ...provider,
              instanceId: claudeId,
              driver: "claudeAgent",
              checkedAt,
              auth: { status: "authenticated", email: "default@example.test" },
            }),
          ]);
          const signedIn = yield* Stream.fromQueue(events).pipe(
            Stream.mapEffect(() => service.list()),
            Stream.map(defaultOf),
            Stream.filter((account) => account.status === "ready" && account.message === undefined),
            Stream.runHead,
          );
          expect(signedIn).toMatchObject({
            _tag: "Some",
            value: { active: true, status: "ready" },
          });
          yield* logout();
          group = claudeGroup(
            yield* service.switchAccount({ accountId: ProviderAccountId.make(seeded.ids.b!) }),
          );
          expect(group.activeAccountId).toBe(seeded.ids.b);
          expect(group.accounts).toHaveLength(2);
          expect(defaultOf(yield* service.list())).toMatchObject({
            active: false,
            status: "signedOut",
            message: claudeTerminalLogoutMessage,
            email: "default@example.test",
          });
          expect((yield* readCredentials(seeded.activeHome)).claudeAiOauth).toEqual(
            seeded.credentials("b").claudeAiOauth,
          );
        }),
        false,
        {
          claudeHomePath: NodePath.join(root, "claude"),
          providerRegistry: Effect.gen(function* () {
            updates = yield* PubSub.unbounded<readonly ServerProvider[]>();
            return { streamChanges: Stream.fromPubSub(updates) };
          }),
          before: async () => {
            seeded = await seedClaudeStores(["b"]);
          },
        },
      );
    });

    // S11: Default's first identity is never captured from another saved account's login,
    // nor while a switch journal owns the active home.
    it.effect("never captures another saved account's live identity as Default's", () => {
      const stateDir = NodePath.join(root, "state/userdata");
      const activeHome = NodePath.join(root, "claude");
      let defaultId: string;
      let bId: string;
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const group = claudeGroup(yield* service.list());
          expect((yield* storedEntry(stateDir, defaultId)).lastUsage?.email).toBeUndefined();
          // The live login is B's, so the selection moved to B like any terminal login.
          expect(group.activeAccountId).toBe(bId);
        }),
        false,
        {
          claudeHomePath: activeHome,
          before: async () => {
            const registry = await createProviderAccountRegistry({ stateDir });
            const group = await registry.list("claudeAgent", activeHome, activeHome, activeHome);
            defaultId = group.activeAccountId;
            const b = await registry.createManaged({
              driver: "claudeAgent",
              label: "B",
              sharedHomePath: activeHome,
            });
            bId = b.id;
            await registry.update(b.id, {
              status: "ready",
              lastUsage: { email: "b@example.test", accountUuid: "uuid-b", checkedAt },
            });
            await NodeFSP.writeFile(
              NodePath.join(activeHome, ".claude.json"),
              JSON.stringify({
                oauthAccount: { emailAddress: "b@example.test", accountUuid: "uuid-b" },
              }),
            );
          },
        },
      );
    });

    it.effect("never captures Default's identity while a switch journal is pending", () => {
      const stateDir = NodePath.join(root, "state/userdata");
      const activeHome = NodePath.join(root, "claude");
      return run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const group = claudeGroup(yield* service.list());
          expect(group.warning).toContain("A previous Claude account switch didn't finish:");
          const active = group.accounts.find((account) => account.active)!;
          expect((yield* storedEntry(stateDir, active.id)).lastUsage?.email).toBeUndefined();
        }),
        false,
        {
          claudeHomePath: activeHome,
          before: async () => {
            await NodeFSP.mkdir(activeHome, { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(activeHome, ".claude.json"),
              JSON.stringify({ oauthAccount: { emailAddress: "someone@example.test" } }),
            );
            // A journal for another home: recovery refuses it and keeps the barrier.
            await NodeFSP.mkdir(stateDir, { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(stateDir, "claude-credential-switch.json"),
              JSON.stringify({ version: 1, phase: "prepared", activeHome: "/elsewhere" }),
            );
          },
        },
      );
    });

    it.effect("keeps a known identity when a usage probe reports none", () =>
      run(
        Effect.gen(function* () {
          const service = yield* ProviderAccountsService;
          const config = yield* ServerConfig.ServerConfig;
          yield* service.refreshUsage({ accountIds: [seeded!.id], force: true });
          const listed = (yield* service.list()).groups
            .flatMap((group) => group.accounts)
            .find((account) => account.id === seeded!.id);
          expect(listed).toMatchObject({ email: "other@example.test", status: "ready" });
          expect(listed?.usage?.windows).toHaveLength(1);
          expect((yield* storedEntry(config.stateDir, seeded!.id)).lastUsage?.email).toBe(
            "other@example.test",
          );
        }),
        true,
        {
          probe: (() =>
            Effect.succeed({
              checkedAt,
              status: "ready",
              usage: {
                checkedAt,
                windows: [{ id: "session", label: "5h", kind: "session", usedPercent: 10 }],
              },
            } satisfies AccountUsage)) as unknown as Probe,
        },
      ),
    );
  });
});
