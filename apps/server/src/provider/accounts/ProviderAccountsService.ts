// oxlint-disable effecttsgo/global-date, effecttsgo/global-date-in-effect, effecttsgo/node-builtin-import -- fork: native credential/CLI boundary uses Node I/O and wall-clock timing outside the Effect runtime.
// fork: provider accounts
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Digest from "effect/crypto/Digest";
import { antigravityUsageNeedsSignIn } from "../antigravityUsageLimits.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import { antigravityAccountContinuationKey } from "./AntigravityAccountHome.ts";
import { defaultProviderContinuationIdentity } from "@t3tools/provider-core/server/driver";
import { signInAntigravityAccount } from "./AntigravityAccountLogin.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ResolvedProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
import {
  ProviderAccountError,
  ProviderAccountId,
  type ProviderAccount,
  type ProviderAccountDriver,
  type ProviderAccountLoginEvent,
  type ProviderAccountAutoSwitchEvent,
  type ProviderAccountsActivityInput,
  type ProviderAccountsSetAutoSwitchExcludedInput,
  type ProviderAccountsSetAutoSwitchInput,
  type ProviderAccountsSetWindowPrimerInput,
  type ProviderAccountsRefreshUsageInput,
  type ProviderAccountsStartLoginInput,
  type ProviderAccountsSwitchInput,
  type ProviderAccountsSnapshot,
} from "@t3tools/contracts/providerAccounts";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { makeProviderAccountAutoSwitch } from "./ProviderAccountAutoSwitch.ts";
import {
  createProviderAccountActivityLog,
  type ProviderAccountActivityRecord,
} from "./ProviderAccountActivityLog.ts";
import { nextAutoSwitchTarget, usageConfirmed } from "./autoSwitchPolicy.ts";
import { makeProviderAccountWindowPrimer } from "./ProviderAccountWindowPrimer.ts";
import { isVerifiedProbe, makeClaudeHotSwitchUsageGuard } from "./ClaudeHotSwitchUsageGuard.ts";
import {
  claudeWindowPrimeLaunch,
  runClaudeWindowPrime,
  type ClaudeWindowPrimeFailure,
} from "./ClaudeWindowPrime.ts";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { ServerConfig } from "../../config.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as ManagedProviders from "../../policy/managedProviders.ts";
import { mergeClaudeProcessEnvironment, resolveClaudeHomePath } from "../Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../Drivers/CodexHomeLayout.ts";
import { ProviderRegistry } from "../ProviderRegistry.ts";
import { ProviderInstanceRegistry } from "../ProviderInstanceRegistry.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { materializeCodexAccountHome } from "./CodexAccountHome.ts";
import { inactiveClaudeProbeEnvironment } from "./ClaudeAccountHome.ts";
import {
  ProviderAccountLogin,
  ProviderAccountLoginError,
  type PreparedProviderAccountLogin,
  type ProviderAccountLoginOptions,
} from "./ProviderAccountLogin.ts";
import { hasIdentity, identityKeeper, keeperRank, sameAccountIdentity } from "./accountIdentity.ts";
import { makeProviderAccountHolds } from "./ProviderAccountHolds.ts";
import {
  createProviderAccountRegistry,
  ProviderAccountRegistryGuardError,
  type ProviderAccountEntry,
} from "./ProviderAccountRegistry.ts";
import {
  makeProviderAccountSwitch,
  resolveProviderAccountConfig,
} from "./ProviderAccountSwitch.ts";
import {
  AccountUsageProbeStaleError,
  makeAccountUsageCache,
  probeAccountUsage,
  type AccountUsage,
} from "./ProviderAccountUsage.ts";

import {
  switchClaudeCredentials,
  recoverClaudeCredentialSwitch,
  claudeCredentialSwitchJournalPath,
  ClaudeCredentialSwitchError,
  type ClaudeCredentialSwitchAbandoned,
  readClaudeConfigIdentity,
  type ClaudeCredentialIdentity,
  type ClaudeCredentialSwitchResult,
} from "./ClaudeCredentialSwitch.ts";

const claudeStoreHomeWarning =
  "Claude home points at a saved account store. Reset the Claude config directory in Settings to use hot switching.";
const claudeHomeChangedWarning =
  "Claude config directory changed in Settings. Restore it to switch accounts.";
/** A terminal `claude auth login` overwrote this account's token in the active home. */
export const claudeTerminalSignedOutMessage =
  "Signed out by a sign-in in the terminal. Sign in again to use this account.";
/** A terminal `claude auth logout` left the active home without any account. */
export const claudeTerminalLogoutMessage = "Signed out in the terminal.";
const claudeBarrierWarning = (reason: string) =>
  `A previous Claude account switch didn't finish: ${reason} Accounts are locked until it's resolved.`;

export { inactiveClaudeProbeEnvironment };
function claudeCredentialLocation(
  state: {
    currentHome: string;
    settings: { homePath: string };
    environment: NodeJS.ProcessEnv;
  },
  homeDirectory: string,
) {
  const configDir = state.settings.homePath.trim()
    ? state.currentHome
    : state.environment.CLAUDE_CONFIG_DIR || undefined;
  const secureDir = state.environment.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  const activeHome =
    secureDir === undefined
      ? state.currentHome
      : NodePath.resolve(secureDir || NodePath.join(homeDirectory, ".claude"));
  const activeConfigDir = secureDir === undefined ? configDir : secureDir || undefined;
  return {
    activeHome,
    activeConfigPath: configDir
      ? NodePath.join(state.currentHome, ".claude.json")
      : NodePath.join(homeDirectory, ".claude.json"),
    ...(activeConfigDir === undefined ? {} : { activeConfigDir }),
  };
}

// Preserve the native cause for local classification; only redacted typed errors cross RPCs.
class AccountStorageFailure extends Schema.TaggedError<AccountStorageFailure>()(
  "AccountStorageFailure",
  { cause: Schema.Unknown },
) {}

/** Like `io`, but interruption abandons the promise; only for waits a finalizer aborts. */
const interruptibleIo = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    try: operation,
    catch: (cause) => new AccountStorageFailure({ cause }),
  }).pipe(
    Effect.catch(({ cause }) => {
      if (
        cause instanceof ProviderAccountRegistryGuardError ||
        cause instanceof ClaudeCredentialSwitchError ||
        cause instanceof ProviderAccountLoginError
      ) {
        return Effect.fail(new ProviderAccountError({ message: cause.message }));
      }
      return Effect.logWarning("Provider account storage operation failed", {
        // Never log raw CLI output, parsed file contents, or credential-bearing causes.
        causeType: cause instanceof Error ? cause.name : typeof cause,
      }).pipe(
        Effect.andThen(
          Effect.fail(
            new ProviderAccountError({ message: "Could not update provider account storage." }),
          ),
        ),
      );
    }),
  );
/**
 * A storage step, once started, finishes before its fiber can be interrupted. Interrupting it
 * mid-write would release the account mutation (or close the service scope) while the write
 * still runs underneath.
 */
const io = <A>(operation: () => Promise<A>) => Effect.uninterruptible(interruptibleIo(operation));

/** The live snapshot, when it describes this entry; otherwise the entry's stored numbers apply. */
function ownSnapshot(entry: ProviderAccountEntry, provider: ServerProvider | undefined) {
  if (entry.driver === "codex" && provider?.auth.subscriptionSharing) return undefined;
  if (entry.driver === "antigravity" && provider) {
    const identity = defaultProviderContinuationIdentity({
      driverKind: ProviderDriverKind.make("antigravity"),
      instanceId: provider.instanceId,
    });
    if (
      provider.continuation?.groupKey !==
      antigravityAccountContinuationKey(identity.continuationKey, entry.homePath)
    )
      return undefined;
  }
  const metadata = entry.lastUsage;
  // The live Claude snapshot describes whoever is signed in to the active home. It belongs to
  // this entry only while it reports the entry's own identity; a terminal login elsewhere must
  // never lend its email, plan or limits to the saved account.
  const foreign =
    entry.driver === "claudeAgent" &&
    metadata !== undefined &&
    provider !== undefined &&
    ((Boolean(metadata.email && provider.auth.email) &&
      metadata.email!.toLowerCase() !== provider.auth.email!.toLowerCase()) ||
      Boolean(
        metadata.workspaceId &&
        provider.auth.workspaceId &&
        metadata.workspaceId !== provider.auth.workspaceId,
      ));
  return (entry.status === "error" && entry.message) || foreign ? undefined : provider;
}

function accountFromEntry(
  entry: ProviderAccountEntry,
  active: boolean,
  provider?: ServerProvider,
  usageRefresh?: ProviderAccount["usageRefresh"],
): ProviderAccount {
  const metadata = entry.lastUsage;
  const snapshot = ownSnapshot(entry, provider);
  // A recorded sign-out (such as a terminal logout) outranks a snapshot taken before it.
  const status =
    entry.status === "pending" ||
    ((entry.status === "error" || entry.status === "signedOut") && entry.message)
      ? entry.status
      : snapshot?.auth.status === "unauthenticated"
        ? "signedOut"
        : snapshot?.auth.status === "authenticated"
          ? "ready"
          : entry.status;
  const email = snapshot?.auth.email ?? metadata?.email;
  const plan = snapshot?.auth.label ?? metadata?.plan;
  const liveUsage = snapshot?.usageLimits;
  const storedUsage = metadata?.usage;
  const usage =
    liveUsage &&
    (!storedUsage || Date.parse(liveUsage.checkedAt) >= Date.parse(storedUsage.checkedAt))
      ? liveUsage
      : storedUsage;
  return {
    id: ProviderAccountId.make(entry.id),
    driver: entry.driver,
    label: entry.label,
    kind: entry.kind,
    active,
    status:
      entry.driver === "antigravity" && status === "ready" && antigravityUsageNeedsSignIn(usage)
        ? "signedOut"
        : status,
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
    ...(usage ? { usage } : {}),
    ...(entry.message ? { message: entry.message } : {}),
    ...(entry.autoSwitchExcluded ? { autoSwitchExcluded: true } : {}),
    ...(usageRefresh ? { usageRefresh } : {}),
  };
}

/** The identity an entry recorded from its own sign-in; never the live home's. */
const storedIdentity = (entry: ProviderAccountEntry): ClaudeCredentialIdentity => ({
  ...(entry.lastUsage?.email ? { email: entry.lastUsage.email } : {}),
  ...(entry.lastUsage?.accountUuid ? { accountUuid: entry.lastUsage.accountUuid } : {}),
  ...(entry.lastUsage?.workspaceId ? { workspaceId: entry.lastUsage.workspaceId } : {}),
});
/** The saved account that owns a live identity, by the keeper rule. */
const keeperOf = (
  entries: ReadonlyArray<ProviderAccountEntry>,
  identity: ClaudeCredentialIdentity,
  excludeId?: string,
) => identityKeeper(entries, identity, storedIdentity, excludeId);
/** The usage the cache compares against; pending entries count as errored. */
const previousUsage = (entry: ProviderAccountEntry): AccountUsage | undefined =>
  entry.lastUsage
    ? { ...entry.lastUsage, status: entry.status === "pending" ? "error" : entry.status }
    : undefined;
/** An inactive Claude account's own store. Never the active home or the shared home. */
const claudeStoreOf = (entry: ProviderAccountEntry) =>
  entry.storePath ?? (entry.kind === "managed" ? entry.homePath : undefined);

/**
 * Best known identity per account. The active Claude account prefers the active home's live
 * config, unless the registry knows a different identity (a terminal login the next switch
 * files away). The kept account of each identity is Default, then the oldest ready account.
 */
function accountIdentities(
  entries: ReadonlyArray<ProviderAccountEntry>,
  accounts: ReadonlyArray<ProviderAccount>,
  live: ClaudeCredentialIdentity | undefined,
) {
  const identities = new Map<string, ClaudeCredentialIdentity>();
  for (const entry of entries) {
    const account = accounts.find((candidate) => candidate.id === entry.id)!;
    const stored = storedIdentity(entry);
    const saved: ClaudeCredentialIdentity = hasIdentity(stored)
      ? stored
      : account.email
        ? { email: account.email }
        : {};
    const useLive =
      account.active &&
      live !== undefined &&
      hasIdentity(live) &&
      (!hasIdentity(saved) || sameAccountIdentity(saved, live));
    identities.set(entry.id, useLive ? live : saved);
  }
  const rank = (account: ProviderAccount) => keeperRank(account);
  const kept = entries
    .filter((entry) => entry.kind !== "external" && entry.status !== "pending")
    .map((entry) => ({ entry, account: accounts.find((account) => account.id === entry.id)! }))
    .toSorted(
      (left, right) =>
        rank(left.account) - rank(right.account) ||
        left.entry.createdAt.localeCompare(right.entry.createdAt),
    );
  const duplicateOf = (entry: ProviderAccountEntry) => {
    const identity = identities.get(entry.id)!;
    if (entry.kind !== "managed" || entry.status === "pending" || !hasIdentity(identity)) return;
    const original = kept.find((candidate) =>
      sameAccountIdentity(identities.get(candidate.entry.id)!, identity),
    );
    return original && original.entry.id !== entry.id ? original.account.id : undefined;
  };
  return { identities, duplicateOf };
}

/** `15m`, `2h`, `1h 30m`: how long a rate-limited account waits before the next check. */
function formatActivityWait(ms: number) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours === 0 ? `${minutes}m` : rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

const claudeGroupOf = (snapshot: ProviderAccountsSnapshot) =>
  snapshot.groups.find((group) => group.driver === "claudeAgent");

type LoginClient = Pick<
  ProviderAccountLogin,
  "start" | "isBusy" | "logout" | "submitCode" | "cancel"
>;
type CreateLogin = (options: ProviderAccountLoginOptions) => LoginClient;
const make = Effect.fn("ProviderAccountsService.make")(function* (
  createLogin: CreateLogin = (options) => new ProviderAccountLogin(options),
  probe: typeof probeAccountUsage = probeAccountUsage,
  runPrime: typeof runClaudeWindowPrime = runClaudeWindowPrime,
) {
  const config = yield* ServerConfig;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const settings = yield* ServerSettingsService;
  const hostEnvironment = ManagedProviders.providerHostEnvironment(
    settings.managedPolicy,
    yield* HostProcess.Environment,
  );
  const agyId = defaultInstanceIdForDriver(ProviderDriverKind.make("antigravity"));
  const blockedReason = (driver: ProviderAccountDriver) =>
    ManagedProviders.disallowedDriverReason(
      settings.managedPolicy,
      ProviderDriverKind.make(driver),
    );
  const readSettings = settings.getSettings.pipe(
    Effect.tapError((cause) =>
      Effect.logDebug("Could not read provider settings.", { reason: cause._tag }),
    ),
    Effect.mapError(
      () => new ProviderAccountError({ message: "Could not read provider settings." }),
    ),
  );
  const accountBlockReason = Effect.fn("providerAccounts.blockReason")(function* (
    driver: ProviderAccountDriver,
    current?: ServerSettings,
  ) {
    const policyBlock = blockedReason(driver);
    if (policyBlock !== undefined) return policyBlock;
    if (driver === "antigravity") {
      const instance = yield* instances.getInstance(agyId);
      return instance?.enabled && instance.accountProfiles
        ? undefined
        : "Enable Antigravity with a personal Google sign-in in provider settings.";
    }
    if (driver !== "codex") return undefined;
    const codex = yield* resolveProviderAccountConfig(current ?? (yield* readSettings), "codex");
    // Managed ChatGPT stores its credentials outside the CLI homes this switcher controls.
    return codex.setupMode === "managed"
      ? "Open provider settings to change this managed ChatGPT connection."
      : undefined;
  });
  const requireAllowed = Effect.fn("providerAccounts.requireAllowed")(function* (
    driver: ProviderAccountDriver,
    current?: ServerSettings,
  ) {
    const message = yield* accountBlockReason(driver, current);
    if (message !== undefined) return yield* new ProviderAccountError({ message });
  });
  const secrets = yield* SecretResolver.SecretResolver;
  const providers = yield* ProviderRegistry;
  const instances = yield* ProviderInstanceRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const snapshots = yield* ProjectionStore.ProjectionStoreV2;
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const runPromise = Effect.runPromiseWith(context);
  const registryLoad = yield* Semaphore.make(1);
  let loadedRegistry: Awaited<ReturnType<typeof createProviderAccountRegistry>> | undefined;
  const claudeManagedRoot = NodePath.join(config.stateDir, "fork", "provider-accounts", "claude");
  const claudeInstanceId = defaultInstanceIdForDriver(ProviderDriverKind.make("claudeAgent"));
  const autoEvents = yield* PubSub.unbounded<ProviderAccountAutoSwitchEvent>();
  yield* Effect.addFinalizer(() => PubSub.shutdown(autoEvents));
  const activity = createProviderAccountActivityLog({ stateDir: config.stateDir });
  // Registered before any fiber is forked, so it runs after they are all interrupted.
  yield* Effect.addFinalizer(() => Effect.promise(() => activity.settled()));
  const runActivityFork = Effect.runForkWith(yield* Effect.context<never>());
  /**
   * Records at an action's commit point. The write is queued in call order but never awaited,
   * so it can't fail or slow the action (it runs under the account mutation); a write error
   * is only a warning.
   */
  const recordActivity = (record: ProviderAccountActivityRecord) =>
    Effect.flatMap(Clock.currentTimeMillis, (at) =>
      Effect.sync(() => {
        void activity.append(record, at).then(
          () =>
            runActivityFork(
              PubSub.publish(autoEvents, {
                _tag: "changed",
                driver: record.driver,
                activity: true,
              }),
            ),
          (cause: unknown) =>
            runActivityFork(
              Effect.logWarning("Could not write the account activity log", {
                causeType: cause instanceof Error ? cause.name : typeof cause,
              }),
            ),
        );
      }),
    );
  // A hot switch keeps the instance's config home, and the instance caches its capabilities
  // probe (identity and limits) per home. A plain refresh would re-publish the previous
  // account's email and limits under a fresh timestamp, which then hides the active account's
  // own usage until the cache expires. Every refresh that follows a credential change drops it.
  const refreshInstanceLive = Effect.fn("providerAccounts.refreshInstanceLive")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const instance = yield* instances.getInstance(instanceId);
    if (instance?.invalidateCaches) yield* instance.invalidateCaches;
    return yield* providers.refreshInstance(instanceId);
  });
  // A hot switch returns as soon as credentials moved; the snapshot follows in the
  // background while list() masks the previous account's identity and limits.
  const refreshClaudeSnapshot = Effect.gen(function* () {
    const observed = observedAccounts.get("claudeAgent");
    if (observed?.checkedAt) staleSnapshots.set("claudeAgent", observed.checkedAt);
    yield* refreshInstanceLive(claudeInstanceId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Claude provider refresh after account switch failed", cause),
      ),
      Effect.forkIn(scope),
    );
  });
  const commitClaudeSwitch = async (
    registry: Awaited<ReturnType<typeof createProviderAccountRegistry>>,
    result: ClaudeCredentialSwitchResult,
  ) => {
    const found: ProviderAccountActivityRecord[] = [];
    // A terminal logout moved the source away with no token; it is signed out, not replaced.
    if (result.sourceSignedOut) {
      const source = await registry.update(result.sourceAccountId, {
        status: "signedOut",
        message: claudeTerminalLogoutMessage,
      });
      found.push({
        driver: "claudeAgent",
        kind: "terminal.logout",
        accountId: ProviderAccountId.make(source.id),
        labels: { account: source.label },
        reason: "Found while switching accounts",
        outcome: "ok",
      });
    }
    if (result.externalIdentity && hasIdentity(result.externalIdentity)) {
      await registry.update(result.originalSourceAccountId, {
        status: "signedOut",
        message: claudeTerminalSignedOutMessage,
      });
      const reused = await registry.get(result.sourceAccountId);
      found.push({
        driver: "claudeAgent",
        kind: "terminal.login",
        toAccountId: ProviderAccountId.make(reused.id),
        labels: { to: reused.label },
        // A terminal login to an unknown account was just saved as a new, pending one.
        ...(reused.status === "pending" ? { created: true } : {}),
        reason: "Found while switching accounts",
        outcome: "ok",
      });
      await registry.update(result.sourceAccountId, {
        status: "ready",
        message: null,
        lastUsage: {
          ...reused.lastUsage,
          ...result.externalIdentity,
          checkedAt: new Date().toISOString(),
        },
      });
    }
    await registry.setClaudeActiveAccount(result.activeAccountId);
    for (const record of found) await runPromise(recordActivity(record));
  };
  // An unfinished switch journal locks every Claude credential operation until it is
  // resolved. Recovery is retried on each mutation; list() only reports the reason.
  let claudeBarrier: string | undefined;
  const recoverClaude = Effect.fn("providerAccounts.recoverClaude")(function* (
    registry: Awaited<ReturnType<typeof createProviderAccountRegistry>>,
  ) {
    if (blockedReason("claudeAgent") !== undefined) return;
    const journalPath = claudeCredentialSwitchJournalPath(config.stateDir);
    const pending = yield* Effect.promise(() =>
      NodeFSP.stat(journalPath).then(
        () => true,
        () => false,
      ),
    );
    if (!pending) {
      claudeBarrier = undefined;
      return;
    }
    const claude = yield* configuration("claudeAgent");
    const outcome = yield* Effect.result(
      Effect.tryPromise({
        try: () =>
          recoverClaudeCredentialSwitch({
            stateDir: config.stateDir,
            managedRoot: claudeManagedRoot,
            ...claudeCredentialLocation(claude, homeDirectory),
            commit: (result) => commitClaudeSwitch(registry, result),
          }),
        catch: (cause) => new AccountStorageFailure({ cause }),
      }).pipe(Effect.uninterruptible),
    );
    if (outcome._tag === "Failure") {
      const cause = outcome.failure.cause;
      claudeBarrier =
        cause instanceof ClaudeCredentialSwitchError
          ? cause.message
          : "Recovery failed; see the server log.";
      yield* Effect.logWarning("Claude credential switch recovery failed", {
        journalPath,
        causeType: cause instanceof Error ? cause.name : typeof cause,
      });
      return;
    }
    claudeBarrier = undefined;
    if (outcome.success && "abandoned" in outcome.success) {
      const abandoned: ClaudeCredentialSwitchAbandoned = outcome.success;
      // Every store was left as it was; reconcile files whatever the active home now holds.
      yield* Effect.logWarning("Abandoned an unrecoverable Claude credential switch", {
        phase: abandoned.phase,
        reason: abandoned.reason,
        journalPath: abandoned.journalPath,
      });
      yield* recordActivity({
        driver: "claudeAgent",
        kind: "recovery.abandonedJournal",
        labels: {},
        reason: abandoned.reason,
        outcome: "skipped",
      });
      return;
    }
    if (outcome.success) yield* refreshClaudeSnapshot;
  });
  const registryEffect = registryLoad.withPermit(
    Effect.gen(function* () {
      if (loadedRegistry) return loadedRegistry;
      const registry = yield* io(() =>
        createProviderAccountRegistry({ stateDir: config.stateDir }),
      );
      yield* recoverClaude(registry);
      loadedRegistry = registry;
      return registry;
    }),
  );
  const requireClaudeReady = Effect.fn("providerAccounts.requireClaudeReady")(function* () {
    const registry = yield* registryEffect;
    yield* recoverClaude(registry);
    if (claudeBarrier !== undefined)
      return yield* new ProviderAccountError({ message: claudeBarrierWarning(claudeBarrier) });
  });
  const mutation = yield* Semaphore.make(1);
  // Bumped per group on every switch so an in-flight probe can tell it started earlier.
  const checkoutGeneration = { claudeAgent: 0, codex: 0, antigravity: 0 };
  const switcher = makeProviderAccountSwitch({ settings, sessions, snapshots, instances });
  const observedAccounts = new Map<ProviderAccountDriver, { id: string; checkedAt?: string }>();
  const staleSnapshots = new Map<ProviderAccountDriver, string>();
  // Hot switches keep the instance running; see ClaudeHotSwitchUsageGuard for why its usage
  // stays unverified for the new account until a probe confirms it.
  const hotSwitchUsage = makeClaudeHotSwitchUsageGuard();
  let autoSwitch: Effect.Success<ReturnType<typeof makeProviderAccountAutoSwitch>> | undefined;
  let windowPrimer: Effect.Success<ReturnType<typeof makeProviderAccountWindowPrimer>> | undefined;
  const changed = (driver: ProviderAccountDriver) =>
    PubSub.publish(autoEvents, { _tag: "changed", driver }).pipe(
      // Account list changes can make a Claude window startable (or not).
      Effect.andThen(driver === "claudeAgent" && windowPrimer ? windowPrimer.notify : Effect.void),
      Effect.asVoid,
    );

  const effectiveEnvironment = Effect.fn("providerAccounts.effectiveEnvironment")(function* (
    current: ServerSettings,
    driver: ProviderAccountDriver,
  ) {
    const configured =
      current.providerInstances[defaultInstanceIdForDriver(ProviderDriverKind.make(driver))]
        ?.environment ?? [];
    const references = configured.flatMap(({ value }) =>
      typeof value === "string" ? [] : [value],
    );
    const values = references.length === 0 ? [] : yield* secrets.read(references);
    const resolved: Array<ResolvedProviderInstanceEnvironment[number]> = [];
    let secretIndex = 0;
    for (const variable of configured) {
      const value = typeof variable.value === "string" ? variable.value : values[secretIndex++];
      if (value === undefined)
        return yield* new ProviderAccountError({
          message: "Could not resolve provider environment secrets.",
        });
      resolved.push({ ...variable, value });
    }
    if (driver === "claudeAgent") {
      const config = yield* resolveProviderAccountConfig(current, driver);
      return yield* mergeClaudeProcessEnvironment(config, resolved, hostEnvironment).pipe(
        Effect.provide(context),
      );
    }
    return yield* mergeProviderInstanceEnvironment(resolved, hostEnvironment);
  });

  const configuration = Effect.fn("providerAccounts.configuration")(function* (
    driver: ProviderAccountDriver,
  ) {
    const current = yield* readSettings;
    yield* requireAllowed(driver, current);
    const environment = yield* effectiveEnvironment(current, driver);
    if (driver === "claudeAgent") {
      const providerSettings = yield* resolveProviderAccountConfig(current, driver);
      const home = yield* resolveClaudeHomePath(providerSettings, environment).pipe(
        Effect.provide(context),
      );
      return {
        driver,
        settings: providerSettings,
        environment,
        currentHome: home,
        sharedHome: home,
      } as const;
    }
    if (driver === "antigravity") {
      const settings = yield* resolveProviderAccountConfig(current, driver);
      const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, agyId).pipe(
        Effect.provide(Digest.layerWebCrypto),
        Effect.provide(context),
      );
      const homePath = settings.accountHomePath?.trim() ?? "";
      return {
        driver,
        settings: { ...settings, homePath },
        environment,
        currentHome: homePath,
        sharedHome: directories.profile,
      } as const;
    }
    const providerSettings = yield* resolveProviderAccountConfig(current, driver);
    const layout = yield* resolveCodexHomeLayout(providerSettings).pipe(Effect.provide(context));
    return {
      driver,
      settings: providerSettings,
      environment,
      currentHome: layout.mode === "direct" ? "" : layout.effectiveHomePath!,
      sharedHome: layout.sharedHomePath,
    } as const;
  });

  const groupState = Effect.fn("providerAccounts.groupState")(function* (
    driver: ProviderAccountDriver,
  ) {
    const registry = yield* registryEffect;
    const resolved = yield* configuration(driver);
    const group = yield* io(() =>
      registry.list(driver, resolved.currentHome, resolved.sharedHome, resolved.settings.homePath),
    );
    const original = group.accounts.find((entry) => entry.kind === "default");
    const sourceConfigPath =
      driver === "claudeAgent" &&
      original?.originalHomePath === "" &&
      !resolved.environment.CLAUDE_CONFIG_DIR?.trim()
        ? NodePath.join(homeDirectory, ".claude.json")
        : NodePath.join(group.sharedHomePath, ".claude.json");
    const relativeHome = NodePath.relative(claudeManagedRoot, resolved.currentHome);
    const managedClaudeHome =
      driver === "claudeAgent" &&
      (relativeHome === "" ||
        (!relativeHome.startsWith(`..${NodePath.sep}`) &&
          relativeHome !== ".." &&
          !NodePath.isAbsolute(relativeHome)));
    const active = group.accounts.find((entry) => entry.id === group.activeAccountId);
    // Any Claude warning also blocks hot switching; the registry owns Codex's warning.
    const claudeWarning =
      driver !== "claudeAgent"
        ? undefined
        : claudeBarrier !== undefined
          ? claudeBarrierWarning(claudeBarrier)
          : managedClaudeHome
            ? claudeStoreHomeWarning
            : active?.kind === "external"
              ? claudeHomeChangedWarning
              : undefined;
    return {
      ...resolved,
      ...group,
      sourceConfigPath,
      ...(claudeWarning ? { warning: claudeWarning } : {}),
    };
  });

  // ~/.claude.json can be large; re-read it only when it changed on disk.
  let liveClaude:
    | { path: string; mtimeMs: number; size: number; identity: ClaudeCredentialIdentity }
    | undefined;
  const liveClaudeIdentity = (state: Parameters<typeof claudeCredentialLocation>[0]) =>
    Effect.promise(async () => {
      const path = claudeCredentialLocation(state, homeDirectory).activeConfigPath;
      const stat = await NodeFSP.stat(path).catch(() => undefined);
      if (!stat) return {};
      if (
        liveClaude?.path === path &&
        liveClaude.mtimeMs === stat.mtimeMs &&
        liveClaude.size === stat.size
      )
        return liveClaude.identity;
      const identity = await readClaudeConfigIdentity(path);
      liveClaude = { path, mtimeMs: stat.mtimeMs, size: stat.size, identity };
      return identity;
    });

  const claudeJournalPending = Effect.promise(() =>
    NodeFSP.stat(claudeCredentialSwitchJournalPath(config.stateDir)).then(
      () => true,
      () => false,
    ),
  );

  const listDetailed = Effect.fn("providerAccounts.listDetailed")(function* () {
    const providerSnapshots = yield* providers.getProviders;
    const current = yield* readSettings;
    const allowedDrivers = yield* Effect.filter(
      ["claudeAgent", "codex", "antigravity"] as const,
      (driver) =>
        accountBlockReason(driver, current).pipe(Effect.map((reason) => reason === undefined)),
    );
    const groups = yield* Effect.forEach(allowedDrivers, (driver) =>
      Effect.gen(function* () {
        const state = yield* groupState(driver);
        const registry = yield* registryEffect;
        const automatic = yield* io(() => registry.getAutoSwitch(driver));
        const google = driver === "antigravity" ? yield* instances.getInstance(agyId) : undefined;
        const usageAllowed =
          driver !== "antigravity" ||
          (google?.accountProfiles ? yield* google.accountProfiles.canReadUsage : false);
        const googleProfiles = google?.accountProfiles;
        const missingPrivateLogins = googleProfiles
          ? new Set(
              yield* Effect.filter(
                state.accounts.filter(
                  (entry) => entry.homePath !== "" && entry.status !== "pending",
                ),
                (entry) =>
                  googleProfiles
                    .hasPrivateCredential(entry.homePath)
                    .pipe(Effect.map((present) => !present)),
                { concurrency: 4 },
              ),
            )
          : undefined;
        const quotaPool =
          driver === "antigravity" ? (automatic.antigravityQuotaPool ?? "gemini") : undefined;
        const automaticState = autoSwitch?.getState(driver);
        const instanceId = defaultInstanceIdForDriver(ProviderDriverKind.make(driver));
        const candidate = providerSnapshots.find((provider) => provider.instanceId === instanceId);
        const observed = observedAccounts.get(driver);
        if (observed && observed.id !== state.activeAccountId && observed.checkedAt) {
          staleSnapshots.set(driver, observed.checkedAt);
        }
        // Settings commit before the instance registry rebuilds. Never label the new
        // account with the old instance's identity or limits during that handoff.
        const stale = staleSnapshots.get(driver);
        const snapshot = candidate && candidate.checkedAt !== stale ? candidate : undefined;
        if (snapshot) staleSnapshots.delete(driver);
        const captured = state.accounts.find((entry) => entry.id === state.activeAccountId);
        const live = driver === "claudeAgent" ? yield* liveClaudeIdentity(state) : undefined;
        // Capture Default's first known identity so a later terminal login cannot silently
        // become the saved Default account when its credentials are checked back in. Never
        // while a switch journal owns the active home, nor another saved account's identity.
        const capturedEmail = live?.email ?? snapshot?.auth.email;
        const capturedIdentity: ClaudeCredentialIdentity = live?.email
          ? live
          : capturedEmail
            ? { email: capturedEmail }
            : {};
        if (
          driver === "claudeAgent" &&
          captured?.kind === "default" &&
          !captured.lastUsage?.email &&
          capturedEmail &&
          claudeBarrier === undefined &&
          !(yield* claudeJournalPending) &&
          !keeperOf(state.accounts, capturedIdentity, captured.id)
        ) {
          yield* io(() =>
            registry.update(captured.id, {
              lastUsage: {
                ...captured.lastUsage,
                checkedAt: snapshot?.checkedAt ?? new Date().toISOString(),
                email: capturedEmail,
                ...(live?.email && live.accountUuid ? { accountUuid: live.accountUuid } : {}),
                ...(live?.email && live.workspaceId ? { workspaceId: live.workspaceId } : {}),
              },
            }),
          );
        }
        observedAccounts.set(driver, {
          id: state.activeAccountId,
          ...(candidate ? { checkedAt: candidate.checkedAt } : {}),
        });
        const overrides =
          driver === "antigravity"
            ? []
            : [
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "CLAUDE_CODE_OAUTH_TOKEN",
                "OPENAI_API_KEY",
                "CLAUDE_SECURESTORAGE_CONFIG_DIR",
              ].filter((key) => Boolean(state.environment[key]));
        const warning = [
          state.warning,
          ...(overrides.length
            ? [`${overrides.join(", ")} may override this account's login.`]
            : []),
        ]
          .filter(Boolean)
          .join(" ");
        const now = yield* Clock.currentTimeMillis;
        const verdict =
          driver === "claudeAgent"
            ? hotSwitchUsage.resolve(state.activeAccountId, snapshot)
            : ({ live: true } as const);
        // Unverified live usage never labels the active account; its verified (or stored)
        // numbers do, while identity and sign-in status still come from the snapshot.
        const activeSnapshot =
          verdict.live || !snapshot
            ? snapshot
            : (() => {
                const { usageLimits: _unverified, ...rest } = snapshot;
                return verdict.usage ? { ...rest, usageLimits: verdict.usage } : rest;
              })();
        const accounts = state.accounts.map((entry) => {
          const active = entry.id === state.activeAccountId;
          // When a manual check may run next, including the shared probe budget.
          const id = ProviderAccountId.make(entry.id);
          let activeAttempt = active ? (cache.get(id) ?? previousUsage(entry)) : undefined;
          if (
            activeAttempt?.lastFailureKind &&
            snapshot &&
            verdict.live &&
            ownSnapshot(entry, snapshot) !== undefined &&
            isVerifiedProbe(snapshot, entry.lastUsage?.email, entry.lastUsage?.workspaceId) &&
            Date.parse(snapshot.usageLimits!.checkedAt) > (activeAttempt.lastAttemptAt ?? 0)
          ) {
            cache.observeMeasurement(
              id,
              {
                checkedAt: snapshot.usageLimits!.checkedAt,
                usage: snapshot.usageLimits!,
                status: "ready",
              },
              activeAttempt,
            );
            activeAttempt = cache.get(id);
          }
          const nextAllowedAt = active
            ? cache.nextAllowedAt(id, now, activeAttempt, true, quotaPool)
            : cache.nextAllowedAt(
                ProviderAccountId.make(entry.id),
                now,
                previousUsage(entry),
                true,
                quotaPool,
              );
          const lastFailureKind = active
            ? activeAttempt?.lastFailureKind
            : entry.lastUsage?.lastFailureKind;
          const rateLimited = lastFailureKind === "rateLimited";
          const account = accountFromEntry(
            entry,
            active,
            active
              ? activeAttempt?.lastFailureKind && activeAttempt.usage && activeSnapshot
                ? { ...activeSnapshot, usageLimits: activeAttempt.usage }
                : activeSnapshot
              : undefined,
            nextAllowedAt > now || lastFailureKind
              ? {
                  ...(nextAllowedAt > 0
                    ? { nextAllowedAt: DateTime.formatIso(DateTime.makeUnsafe(nextAllowedAt)) }
                    : {}),
                  rateLimited,
                }
              : undefined,
          );
          if (missingPrivateLogins?.has(entry)) {
            const {
              email: _email,
              usage: _oldUsage,
              usageRefresh: _oldRefresh,
              ...signedOut
            } = account;
            return { ...signedOut, status: "signedOut" as const };
          }
          if (!usageAllowed) {
            // The latest Google snapshot may still predate the user revoking usage access.
            const { email: _email, ...withoutIdentity } = account;
            return {
              ...withoutIdentity,
              usage: {
                checkedAt: entry.lastUsage?.checkedAt ?? entry.createdAt,
                windows: [],
                needsUsageAccess: true as const,
              },
            };
          }
          return active && !verdict.live ? { ...account, usagePending: true as const } : account;
        });
        const activeEntry = state.accounts.find((entry) => entry.id === state.activeAccountId);
        const activeUsageLive =
          usageAllowed &&
          verdict.live &&
          activeEntry !== undefined &&
          ownSnapshot(activeEntry, snapshot) !== undefined;
        const { identities, duplicateOf } = accountIdentities(state.accounts, accounts, live);
        const groupAccounts = state.accounts.map((entry, index) => {
          const original = duplicateOf(entry);
          return { ...accounts[index]!, ...(original ? { duplicateOf: original } : {}) };
        });
        const next = nextAutoSwitchTarget({
          now,
          config: automatic,
          activeAccountId: ProviderAccountId.make(state.activeAccountId),
          accounts: groupAccounts.map((account) => ({
            ...account,
            loginInProgress: login.isBusy(account.id),
          })),
        });
        const primer =
          driver === "claudeAgent" ? yield* io(() => registry.getWindowPrimer()) : undefined;
        const lastPrimed = Object.entries(primer?.primedAt ?? {})
          .filter(([id]) => state.accounts.some((entry) => entry.id === id))
          .toSorted((left, right) => right[1] - left[1])[0];
        const group = {
          driver,
          instanceId,
          switchMode: driver === "claudeAgent" ? ("hot" as const) : ("restart" as const),
          activeAccountId: ProviderAccountId.make(state.activeAccountId),
          autoSwitch: {
            enabled: automatic.enabled,
            thresholdPercent: automatic.thresholdPercent,
            weeklyThresholdPercent: automatic.weeklyThresholdPercent,
            ...(driver === "claudeAgent"
              ? { includeFableUsage: automatic.includeFableUsage ?? false }
              : {}),
            ...(driver === "antigravity"
              ? { antigravityQuotaPool: automatic.antigravityQuotaPool ?? "gemini" }
              : {}),
            ...(automatic.enabled ? automaticState : {}),
            state: !automatic.enabled
              ? ("off" as const)
              : automaticState?.state && automaticState.state !== "off"
                ? automaticState.state
                : ("watching" as const),
            ...(automatic.lastSwitch
              ? {
                  lastSwitch: {
                    ...automatic.lastSwitch,
                    fromAccountId: ProviderAccountId.make(automatic.lastSwitch.fromAccountId),
                    toAccountId: ProviderAccountId.make(automatic.lastSwitch.toAccountId),
                  },
                }
              : {}),
          },
          ...(primer
            ? {
                windowPrimer: {
                  enabled: primer.enabled,
                  ...(primer.enabled ? windowPrimer?.getState() : {}),
                  ...(lastPrimed
                    ? {
                        lastPrimedAt: new Date(lastPrimed[1]).toISOString(),
                        lastPrimedAccountId: ProviderAccountId.make(lastPrimed[0]),
                      }
                    : {}),
                },
              }
            : {}),
          ...(next ? { nextAccountId: next.accountId } : {}),
          ...(next?.due ? { nextAccountDue: true as const } : {}),
          accounts: groupAccounts,
          ...(warning ? { warning } : {}),
        };
        return { group, identities, activeUsageLive };
      }),
    );
    return {
      snapshot: { groups: groups.map((entry) => entry.group) },
      identities: new Map(groups.flatMap((entry) => [...entry.identities])),
      activeUsageLive: new Map(groups.map((entry) => [entry.group.driver, entry.activeUsageLive])),
    };
  });

  /**
   * Files a terminal `claude auth login` under the right saved account. The caller holds the
   * account mutation. No credential moves: the active home already holds the live login, so
   * only the active selection changes. The previous account's store stays checked out, and
   * its token was overwritten by the terminal login, so it is marked signed out.
   */
  const reconcileClaudeUnlocked = Effect.fn("providerAccounts.reconcileClaude")(function* () {
    if (blockedReason("claudeAgent") !== undefined) return false;
    const registry = yield* registryEffect;
    // An unfinished switch owns the active home until recovery resolves it.
    if ((yield* claudeJournalPending) || claudeBarrier !== undefined) return false;
    const state = yield* groupState("claudeAgent");
    if (state.warning) return false;
    const active = state.accounts.find((entry) => entry.id === state.activeAccountId);
    // A sign-in into the active home finishes through its own completion.
    if (!active || active.kind === "external" || login.isBusy(active.id)) return false;
    const live = yield* liveClaudeIdentity(state);
    const known = storedIdentity(active);
    // A terminal logout: the active account is signed out; nothing else changes.
    if (!hasIdentity(live)) {
      if (
        !hasIdentity(known) ||
        (active.status === "signedOut" && active.message) ||
        (active.status === "error" && active.message)
      )
        return false;
      yield* io(() =>
        registry.update(active.id, { status: "signedOut", message: claudeTerminalLogoutMessage }),
      );
      yield* Effect.logInfo("The active Claude account was signed out in the terminal");
      yield* recordActivity({
        driver: "claudeAgent",
        kind: "terminal.logout",
        accountId: ProviderAccountId.make(active.id),
        labels: { account: active.label },
        outcome: "ok",
      });
      yield* changed("claudeAgent");
      return true;
    }
    const keeper = keeperOf(state.accounts, live);
    // Default's first identity is captured from the live home, unless it is another
    // saved account's: then the selection moves to that account like any terminal login.
    if (!hasIdentity(known) && active.kind === "default" && !keeper) return false;
    const activeMatches = hasIdentity(known) && sameAccountIdentity(known, live);
    // The active account is the live identity's keeper, or the only account that knows it.
    if (activeMatches && (!keeper || keeper.id === active.id)) {
      // Signed back in after a terminal logout.
      if (active.status !== "signedOut" || active.message !== claudeTerminalLogoutMessage)
        return false;
      yield* io(() => registry.update(active.id, { status: "ready", message: null }));
      yield* recordActivity({
        driver: "claudeAgent",
        kind: "terminal.login",
        toAccountId: ProviderAccountId.make(active.id),
        labels: { to: active.label },
        outcome: "ok",
      });
      yield* changed("claudeAgent");
      return true;
    }
    // Unknown active identity and no saved match: the live login may well be its own.
    if (!activeMatches && !keeper && !hasIdentity(known)) return false;
    const target =
      keeper ??
      (yield* io(async () => {
        const created = await registry.createManaged({
          driver: "claudeAgent",
          label: live.email ?? "Terminal account",
          sharedHomePath: state.sharedHomePath,
          sourceConfigPath: state.sourceConfigPath,
        });
        // The terminal login is this new account's own sign-in.
        await registry.update(created.id, {
          status: "ready",
          message: null,
          lastUsage: { ...live, checkedAt: new Date().toISOString() },
        });
        return created;
      }));
    yield* io(async () => {
      // An empty store is the checked-out state; the next switch-away files the live token.
      await registry.ensureClaudeStore(target.id);
      // The previous account leaves checked out too: an inactive account always has its own
      // store, so it never signs in or probes through the active home.
      await registry.ensureClaudeStore(active.id);
      if (keeper) await registry.update(target.id, { status: "ready", message: null });
      await registry.setClaudeActiveAccount(target.id);
      // A conflicting sign-in keeps its own, more specific message.
      if (!(active.status === "error" && active.message))
        await registry.update(active.id, {
          status: "signedOut",
          message: claudeTerminalSignedOutMessage,
        });
    });
    // Same live credentials: the provider snapshot now describes the new selection.
    const observed = observedAccounts.get("claudeAgent");
    if (observed) observedAccounts.set("claudeAgent", { ...observed, id: target.id });
    checkoutGeneration.claudeAgent++;
    cache.forget(ProviderAccountId.make(active.id));
    cache.forget(ProviderAccountId.make(target.id));
    yield* Effect.logInfo("Filed a terminal Claude sign-in under its saved account", {
      created: !keeper,
    });
    yield* recordActivity({
      driver: "claudeAgent",
      kind: "terminal.login",
      fromAccountId: ProviderAccountId.make(active.id),
      toAccountId: ProviderAccountId.make(target.id),
      labels: { from: active.label, to: target.label },
      ...(keeper ? {} : { created: true }),
      outcome: "ok",
    });
    yield* changed("claudeAgent");
    return true;
  });
  /** Reconciles when no account mutation is running; mutations reconcile on their own. */
  const reconcileClaudeIfIdle = mutation
    .withPermitsIfAvailable(1)(reconcileClaudeUnlocked())
    .pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("Reconciling the active Claude account failed", cause),
      ),
    );

  const list = Effect.fn("providerAccounts.list")(function* (): Effect.fn.Return<
    ProviderAccountsSnapshot,
    ProviderAccountError
  > {
    yield* reconcileClaudeIfIdle;
    return (yield* listDetailed()).snapshot;
  });

  // Probes and window starts hold their account; a switch waits for them and blocks new ones.
  const holds = makeProviderAccountHolds();
  // Manual active-account checks bypass the provider's success cache, but share one
  // admission gate across clients so Refresh cannot turn a 429 into repeated probes.
  const readGoogleUsage = Effect.fn("providerAccounts.readGoogleUsage")(function* (
    profile: string,
  ) {
    const instance = yield* instances.getInstance(agyId);
    if (!instance?.accountProfiles)
      return yield* new ProviderAccountError({
        message: "Antigravity account usage is unavailable.",
      });
    const usage = yield* instance.accountProfiles.usage(profile).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("Could not read Antigravity usage.", { reason: cause._tag }),
      ),
      Effect.mapError(
        () => new ProviderAccountError({ message: "Could not read Antigravity usage." }),
      ),
    );
    const signedOut = antigravityUsageNeedsSignIn(usage);
    return {
      checkedAt: usage.checkedAt,
      usage,
      status: signedOut ? ("signedOut" as const) : ("ready" as const),
    };
  });
  const refreshActiveAccountUsage = Effect.fn("providerAccounts.refreshActiveUsage")(function* (
    id: ProviderAccountId,
  ) {
    const registry = yield* registryEffect;
    const entry = yield* io(() => registry.get(id));
    const state = yield* groupState(entry.driver);
    const generation = checkoutGeneration[entry.driver];
    if (state.activeAccountId !== id || (entry.driver === "claudeAgent" && claudeBarrier))
      return yield* new AccountUsageProbeStaleError({ message: "Account changed before refresh." });
    const instanceId = defaultInstanceIdForDriver(ProviderDriverKind.make(entry.driver));
    if (entry.driver === "antigravity") {
      const result = yield* holds.shared(id)(readGoogleUsage(entry.homePath || state.sharedHome));
      if (
        generation !== checkoutGeneration.antigravity ||
        (yield* groupState(entry.driver)).activeAccountId !== id
      )
        return yield* new AccountUsageProbeStaleError({
          message: "Account changed during refresh.",
        });
      return result;
    }
    const refreshed = yield* holds.shared(id)(refreshInstanceLive(instanceId));
    if (
      generation !== checkoutGeneration[entry.driver] ||
      (yield* groupState(entry.driver)).activeAccountId !== id
    )
      return yield* new AccountUsageProbeStaleError({ message: "Account changed during refresh." });
    const candidate = refreshed.find((provider) => provider.instanceId === instanceId);
    const snapshot = ownSnapshot(entry, candidate);
    if (!snapshot || snapshot.auth.status !== "authenticated" || !snapshot.usageLimits)
      return yield* new ProviderAccountError({ message: "Could not verify active account usage." });
    if (
      entry.driver === "claudeAgent" &&
      !snapshot.usageLimits.unavailable &&
      !hotSwitchUsage.resolve(id, snapshot).live
    )
      return yield* new AccountUsageProbeStaleError({
        message: "Active usage is not verified for this account.",
      });
    return {
      checkedAt: snapshot.usageLimits.checkedAt,
      status: "ready" as const,
      ...(snapshot.auth.email ? { email: snapshot.auth.email } : {}),
      ...(snapshot.auth.label ? { plan: snapshot.auth.label } : {}),
      usage: snapshot.usageLimits,
    };
  });

  const cache = makeAccountUsageCache({
    allowActive: true,
    probe: Effect.fn("providerAccounts.probeSavedAccount")(function* (id: ProviderAccountId) {
      const registry = yield* registryEffect;
      const entry = yield* io(() => registry.get(id));
      const state = yield* groupState(entry.driver);
      if (state.activeAccountId === id) return yield* refreshActiveAccountUsage(id);
      const generation = checkoutGeneration[entry.driver];
      const homePath =
        entry.driver === "claudeAgent" ? claudeStoreOf(entry) : entry.homePath || state.sharedHome;
      // refreshUsage never asks for a Claude account without a store; fail closed anyway.
      if (homePath === undefined)
        return yield* new AccountUsageProbeStaleError({
          message: "Account has no saved store to probe.",
        });
      const input = { homePath, cwd: config.cwd };
      const result: AccountUsage = yield* holds.shared(entry.id)(
        Effect.gen(function* () {
          if (state.driver === "antigravity") {
            // A removal may have completed while a quota read was waiting for this profile.
            yield* io(() => registry.get(entry.id));
            return yield* readGoogleUsage(homePath);
          }
          if (state.driver === "claudeAgent")
            return yield* probe({
              ...input,
              driver: state.driver,
              settings: state.settings,
              environment: inactiveClaudeProbeEnvironment(state.environment),
            });
          return yield* probe({
            ...input,
            driver: state.driver,
            settings: state.settings,
            environment: state.environment,
          });
        }).pipe(Effect.provide(context)),
      );
      // A probe measures whoever is signed in to the store. Numbers of another identity
      // must never land on this entry.
      const expectedEmail = entry.lastUsage?.email;
      const reportedEmail = result.email;
      if (
        reportedEmail &&
        expectedEmail &&
        reportedEmail.toLowerCase() !== expectedEmail.toLowerCase()
      ) {
        yield* Effect.logWarning("Dropped a usage probe that reported another account", {
          accountId: entry.id,
          driver: entry.driver,
        });
        return yield* new AccountUsageProbeStaleError({
          message: "Usage probe reported another account.",
        });
      }
      // The store was probed before a checkout moved its credentials; drop the result.
      if (
        generation !== checkoutGeneration[entry.driver] ||
        (yield* groupState(entry.driver)).activeAccountId === entry.id
      ) {
        return yield* new AccountUsageProbeStaleError({
          message: "Account was switched during its usage probe.",
        });
      }
      return result;
    }),
  });

  /** Also reports which accounts got a new measurement, for the auto-switch policy. */
  const refreshUsageMeasured = Effect.fn("providerAccounts.refreshUsageMeasured")(function* (
    input: ProviderAccountsRefreshUsageInput,
    notifyAutoSwitch: boolean,
  ) {
    const registry = yield* registryEffect;
    const measured = new Set<ProviderAccountId>();
    const snapshot = yield* list();
    const claudeGroup = snapshot.groups.find((group) => group.driver === "claudeAgent");
    if (claudeGroup?.accounts.some((account) => !account.active))
      yield* mutation.withPermit(recoverClaude(registry));
    yield* Effect.forEach(
      snapshot.groups.flatMap((group) => group.accounts),
      (account) =>
        Effect.gen(function* () {
          if (
            (account.driver === "antigravity" && account.usage?.needsUsageAccess) ||
            (account.active && !input.accountIds?.includes(account.id)) ||
            account.status === "pending" ||
            (account.status === "error" && Boolean(account.message)) ||
            (input.accountIds && !input.accountIds.includes(account.id)) ||
            (account.driver === "claudeAgent" && claudeBarrier !== undefined)
          )
            return;
          const entry = yield* io(() => registry.get(account.id));
          // An inactive Claude account is probed in its own store or not at all.
          if (
            !account.active &&
            entry.driver === "claudeAgent" &&
            claudeStoreOf(entry) === undefined
          )
            return;
          const previous =
            account.active && account.usage
              ? {
                  ...previousUsage(entry),
                  checkedAt: account.usage.checkedAt,
                  usage: account.usage,
                  status: "ready" as const,
                }
              : previousUsage(entry);
          const { usage: result, measured: fresh } = yield* cache.refreshMeasured({
            id: account.id,
            active: account.active,
            ...(account.driver === "antigravity"
              ? {
                  antigravityQuotaPool:
                    snapshot.groups.find((group) => group.driver === "antigravity")?.autoSwitch
                      .antigravityQuotaPool ?? "gemini",
                }
              : {}),
            includeFableUsage:
              account.driver === "claudeAgent" &&
              claudeGroup?.autoSwitch.includeFableUsage === true,
            ...(previous ? { previous } : {}),
            ...(input.force === undefined ? {} : { force: input.force }),
          });
          if (fresh) measured.add(account.id);
          // A probe measures usage; the identity stays the one the account signed in with.
          // Probes report no account uuid and may omit the email.
          if (result)
            yield* io(() =>
              registry.update(account.id, {
                status: result.status,
                lastUsage: { ...result, ...storedIdentity(entry) },
              }),
            );
          // Once per backoff period: a rate limit that continues is not logged again.
          if (
            result?.lastFailureKind === "rateLimited" &&
            entry.lastUsage?.lastFailureKind !== "rateLimited"
          ) {
            const now = yield* Clock.currentTimeMillis;
            const wait = (result.nextAllowedAt ?? now) - now;
            yield* recordActivity({
              driver: entry.driver,
              kind: "usage.rateLimited",
              accountId: account.id,
              labels: { account: entry.label },
              ...(wait > 0 ? { reason: `Retrying in ${formatActivityWait(wait)}` } : {}),
              outcome: "failed",
            });
          }
        }),
      { concurrency: 2 },
    );
    if (windowPrimer) yield* windowPrimer.notify;
    // New candidate numbers can change the auto-switch decision; its own probes re-read.
    if (notifyAutoSwitch && autoSwitch)
      for (const driver of ["claudeAgent", "codex", "antigravity"] as const)
        if (
          snapshot.groups
            .find((group) => group.driver === driver)
            ?.accounts.some((account) => measured.has(account.id))
        )
          yield* autoSwitch.notify(driver);
    return { snapshot: yield* list(), measured };
  });
  const refreshUsage = (input: ProviderAccountsRefreshUsageInput) =>
    refreshUsageMeasured(input, true).pipe(Effect.map(({ snapshot }) => snapshot));

  const deleteManagedHome = (entry: {
    accountId: string;
    driver: ProviderAccountDriver;
    homePath: string;
  }) =>
    io(async () => {
      const expected = NodePath.join(
        config.stateDir,
        "fork",
        "provider-accounts",
        entry.driver === "claudeAgent" ? "claude" : entry.driver,
        entry.accountId,
      );
      if (NodePath.resolve(entry.homePath) !== NodePath.resolve(expected))
        throw new Error("Refusing to delete an unmanaged account home.");
      // Node's recursive rm unlinks symlinks instead of descending into their targets.
      await NodeFSP.rm(entry.homePath, { recursive: true, force: true });
    });

  const login = createLogin({
    googleLogin: (owner, account, prompt, signal) =>
      runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const instance = yield* instances.getInstance(agyId);
            if (!instance?.accountProfiles)
              return yield* new ProviderAccountError({
                message: "Enable Google sign-in in Antigravity settings first.",
              });
            const auth = yield* instance.accountProfiles.auth(account.homePath);
            const state = yield* groupState("antigravity");
            const stopSessions =
              state.activeAccountId !== account.accountId
                ? Effect.void
                : Effect.gen(function* () {
                    const snapshot = yield* snapshots.getShellSnapshot();
                    if (
                      snapshot.threads.some(
                        (thread) =>
                          thread.providerInstanceId === agyId &&
                          (thread.activeRunId !== null ||
                            ["preparing", "running", "waiting"].includes(thread.status) ||
                            (thread.pendingBackgroundTasks?.length ?? 0) > 0),
                      )
                    )
                      return yield* new ProviderAccountError({
                        message: "Finish running Antigravity turns before signing in again.",
                      });
                    yield* sessions.closeInstance(agyId);
                  }).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderSetupError({
                          cause,
                          instanceId: agyId,
                          operation: "start",
                          detail: "Finish running Antigravity turns before signing in again.",
                        }),
                    ),
                  );
            yield* signInAntigravityAccount(auth, agyId, owner, prompt, stopSessions);
            return {};
          }),
        ).pipe(Effect.result),
        { signal },
      ).then((result) => {
        if (result._tag === "Failure")
          throw new ProviderAccountLoginError(
            result.failure._tag === "ProviderSetupError"
              ? result.failure.detail
              : result.failure.message,
          );
        return result.success;
      }),
    prepare: (input) =>
      runPromise(
        mutation.withPermit(
          Effect.gen(function* () {
            yield* requireAllowed(input.driver);
            const registry = yield* registryEffect;
            if (input.driver === "claudeAgent") {
              yield* requireClaudeReady();
              yield* reconcileClaudeUnlocked();
            }
            const state = yield* groupState(input.driver);
            let entry: ProviderAccountEntry;
            if (input.accountId) {
              entry = yield* io(() => registry.get(input.accountId!));
              if (
                entry.driver !== input.driver ||
                (entry.status === "pending" && entry.kind !== "managed")
              )
                return yield* new ProviderAccountError({
                  message: "This account cannot be signed in again right now.",
                });
            } else {
              entry = yield* io(() =>
                registry.createManaged({
                  driver: input.driver,
                  label: input.label ?? "New account",
                  sharedHomePath: state.sharedHomePath,
                  sourceConfigPath: state.sourceConfigPath,
                }),
              );
            }
            const claudeActive =
              entry.driver === "claudeAgent" && entry.id === state.activeAccountId;
            // An inactive Claude account signs in to its own store, created (empty) if needed.
            const homePath = claudeActive
              ? state.currentHome
              : entry.driver === "claudeAgent"
                ? (claudeStoreOf(entry) ??
                  (yield* io(() => registry.ensureClaudeStore(entry.id))).storePath!)
                : entry.homePath || state.sharedHome;
            const environment =
              claudeActive && state.settings.homePath.trim()
                ? { ...state.environment, CLAUDE_CONFIG_DIR: state.currentHome }
                : state.environment;
            return {
              accountId: entry.id,
              driver: entry.driver,
              homePath,
              existing: Boolean(input.accountId) && entry.status !== "pending",
              ...(!input.accountId && !input.label ? { unnamed: true } : {}),
              binaryPath: state.settings.binaryPath,
              environment,
              ...(claudeActive ? { claudeActive: true } : {}),
              cwd: config.cwd,
            } satisfies PreparedProviderAccountLogin;
          }),
        ),
      ),
    complete: (account, identity) =>
      runPromise(
        mutation.withPermit(
          Effect.gen(function* () {
            const registry = yield* registryEffect;
            const { snapshot, identities } = yield* listDetailed();
            // Claude writes the signed-in account uuid next to its email; keep it when both agree.
            const writtenPath =
              account.driver !== "claudeAgent"
                ? undefined
                : account.claudeActive
                  ? claudeCredentialLocation(yield* configuration("claudeAgent"), homeDirectory)
                      .activeConfigPath
                  : NodePath.join(account.homePath, ".claude.json");
            const written: ClaudeCredentialIdentity = writtenPath
              ? yield* Effect.promise(() => readClaudeConfigIdentity(writtenPath))
              : {};
            const writtenMatches =
              written.email !== undefined &&
              written.email.toLowerCase() === identity.email?.toLowerCase();
            const workspaceId =
              account.driver === "codex"
                ? identity.workspaceId
                : writtenMatches
                  ? written.workspaceId
                  : undefined;
            const signedIn: ClaudeCredentialIdentity = {
              ...(identity.email ? { email: identity.email } : {}),
              ...(written.accountUuid && writtenMatches
                ? { accountUuid: written.accountUuid }
                : {}),
              ...(workspaceId ? { workspaceId } : {}),
            };
            const accounts =
              snapshot.groups.find((group) => group.driver === account.driver)?.accounts ?? [];
            const self = accounts.find((entry) => entry.id === account.accountId);
            const selfIdentity = identities.get(account.accountId) ?? {};
            // Re-login stays repairable: Default can't be removed, and an account signing in
            // as its own identity is never a new duplicate. The other copy gets `duplicateOf`.
            // A conflict flagged by an earlier sign-in (error with message) is not "own".
            const repairing =
              account.existing &&
              (self?.kind === "default" ||
                (!(self?.status === "error" && self.message) &&
                  hasIdentity(selfIdentity) &&
                  sameAccountIdentity(selfIdentity, signedIn)));
            // Every account of the driver counts, Default and the active one included.
            const duplicate = repairing
              ? undefined
              : accounts.find(
                  (entry) =>
                    entry.id !== account.accountId &&
                    sameAccountIdentity(identities.get(entry.id) ?? {}, signedIn),
                );
            // A new sign-in is discarded by the caller; nothing is persisted for it.
            if (duplicate && !account.existing) {
              yield* recordActivity({
                driver: account.driver,
                kind: "login.failed",
                labels: {
                  account: identity.email ?? self?.label ?? "Google account",
                  to: duplicate.label,
                },
                outcome: "failed",
              });
              return {
                message: `You're already signed in with ${identity.email} as ${duplicate.label}.`,
              };
            }
            const checkedAt = DateTime.formatIso(yield* DateTime.now);
            const message = duplicate
              ? `Signed in as ${identity.email}, which is already saved as ${duplicate.label}. Sign in again with the right account.`
              : null;
            yield* io(() =>
              registry.update(account.accountId, {
                status: duplicate ? "error" : "ready",
                message,
                lastUsage: { ...identity, ...signedIn, checkedAt },
              }),
            );
            if (account.unnamed && identity.email)
              yield* io(() => registry.rename(account.accountId, identity.email!));
            const label =
              (account.unnamed ? identity.email : undefined) ??
              self?.label ??
              identity.email ??
              "Google account";
            yield* recordActivity(
              duplicate
                ? {
                    driver: account.driver,
                    kind: "login.failed",
                    accountId: ProviderAccountId.make(account.accountId),
                    labels: { account: label, to: duplicate.label },
                    reason: `${identity.email} is already saved as ${duplicate.label}`,
                    outcome: "failed",
                  }
                : {
                    driver: account.driver,
                    kind: account.existing ? "login.reauthenticated" : "login.added",
                    accountId: ProviderAccountId.make(account.accountId),
                    labels: { account: label },
                    ...(identity.email && label !== identity.email
                      ? { reason: identity.email }
                      : {}),
                    outcome: "ok",
                  },
            );
            cache.forget(ProviderAccountId.make(account.accountId));
            const observed = observedAccounts.get(account.driver);
            if (observed?.id === account.accountId && observed.checkedAt)
              staleSnapshots.set(account.driver, observed.checkedAt);
            yield* changed(account.driver);
            // A fresh sign-in has no usage yet: probe it once in the background. `force`
            // skips the per-account TTL but the shared budget still gates the attempt.
            if (!message)
              yield* refreshUsage({
                accountIds: [ProviderAccountId.make(account.accountId)],
                force: true,
              }).pipe(
                Effect.andThen(changed(account.driver)),
                Effect.catchCause((cause) =>
                  Effect.logWarning("Usage probe after account sign-in failed", cause),
                ),
                Effect.forkIn(scope),
              );
            return message ? { message } : undefined;
          }),
        ),
      ),
    cleanup: (account) =>
      runPromise(
        mutation.withPermit(
          Effect.gen(function* () {
            const registry = yield* registryEffect;
            yield* deleteManagedHome(account);
            yield* io(() => registry.discardPending(account.accountId));
            yield* changed(account.driver);
          }),
        ),
      ),
  });

  const startLogin = (owner: string, input: ProviderAccountsStartLoginInput) =>
    Stream.callback<ProviderAccountLoginEvent, ProviderAccountError>((queue) =>
      Effect.gen(function* () {
        const access = yield* Effect.result(requireAllowed(input.driver));
        if (access._tag === "Failure") return yield* Queue.fail(queue, access.failure);
        let pendingLogin: Promise<void> | undefined;
        // Scope finalizers run in reverse order: abort first, then await native cleanup.
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await pendingLogin?.catch(() => {});
          }),
        );
        const signal = yield* Effect.abortSignal;
        const callbackContext = yield* Effect.context<never>();
        const runFork = Effect.runForkWith(callbackContext);
        const promise = login.start(
          owner,
          input,
          (event) => {
            const typed: ProviderAccountLoginEvent =
              event._tag === "started" || event._tag === "completed"
                ? { ...event, accountId: ProviderAccountId.make(event.accountId) }
                : event;
            runFork(Queue.offer(queue, typed));
          },
          signal,
        );
        pendingLogin = promise;
        yield* interruptibleIo(() => promise).pipe(
          Effect.catch(() =>
            Queue.offer(queue, {
              _tag: "failed",
              message: "Could not finalize account sign-in.",
            }),
          ),
        );
        if (autoSwitch) yield* autoSwitch.notify(input.driver);
        yield* Queue.end(queue);
      }).pipe(Effect.forkScoped),
    );

  const switchAccountUnlocked = Effect.fn("providerAccounts.switchUnlocked")(function* (
    input: ProviderAccountsSwitchInput,
  ) {
    const registry = yield* registryEffect;
    const entry = yield* io(() => registry.get(input.accountId));
    if (entry.status === "error" && entry.message)
      return yield* new ProviderAccountError({ message: entry.message });
    if (entry.status === "pending" || login.isBusy(entry.id))
      return yield* new ProviderAccountError({
        message: "Finish signing in before switching accounts.",
      });
    if (entry.driver === "claudeAgent") {
      yield* requireClaudeReady();
      yield* reconcileClaudeUnlocked();
    }
    const state = yield* groupState(entry.driver);
    if (entry.driver === "claudeAgent" && state.warning)
      return yield* new ProviderAccountError({ message: state.warning });
    if (state.activeAccountId === entry.id) return yield* list();
    if (entry.driver === "antigravity" && login.isBusy(state.activeAccountId))
      return yield* new ProviderAccountError({
        message: "Finish Google sign-in before switching accounts.",
      });
    // In-flight probes and window starts of either account finish first; new ones wait.
    return yield* holds.exclusive([state.activeAccountId, entry.id])(
      switchHeld(input, entry, state),
    );
  });
  const switchHeld = Effect.fn("providerAccounts.switchHeld")(function* (
    input: ProviderAccountsSwitchInput,
    entry: ProviderAccountEntry,
    state: Effect.Success<ReturnType<typeof groupState>>,
  ) {
    const registry = yield* registryEffect;
    if (entry.driver === "antigravity" && entry.homePath !== "") {
      const instance = yield* instances.getInstance(agyId);
      if (
        !instance?.accountProfiles ||
        !(yield* instance.accountProfiles.hasPrivateCredential(entry.homePath))
      )
        return yield* new ProviderAccountError({
          message: "Sign in to this saved Google account again before switching.",
        });
    }
    if (entry.driver === "claudeAgent") {
      if (login.isBusy(state.activeAccountId))
        return yield* new ProviderAccountError({
          message: "Finish signing in before switching accounts.",
        });
      const source = yield* io(() => registry.ensureClaudeStore(state.activeAccountId));
      const target = yield* io(() => registry.ensureClaudeStore(entry.id));
      const current = (yield* list()).groups
        .find((group) => group.driver === "claudeAgent")
        ?.accounts.find((account) => account.active);
      // Live plan and limits are the source's only while the active home holds its identity.
      // list() only shows the active account usage verified as its own (after an earlier hot
      // switch, its saved numbers until a probe confirmed it), so this never files another
      // account's numbers under the source.
      const live = yield* liveClaudeIdentity(state);
      const sourceIdentity = storedIdentity(source);
      if (
        current &&
        current.status !== "pending" &&
        (!hasIdentity(sourceIdentity) ||
          !hasIdentity(live) ||
          sameAccountIdentity(sourceIdentity, live))
      ) {
        yield* io(() =>
          registry.update(source.id, {
            status: current.status,
            lastUsage: {
              ...source.lastUsage,
              checkedAt:
                current.usage?.checkedAt ?? source.lastUsage?.checkedAt ?? new Date().toISOString(),
              ...(source.lastUsage?.email ? {} : current.email ? { email: current.email } : {}),
              ...(current.plan ? { plan: current.plan } : {}),
              ...(current.usage ? { usage: current.usage } : {}),
            },
          }),
        );
      }
      yield* io(() =>
        switchClaudeCredentials({
          stateDir: config.stateDir,
          managedRoot: claudeManagedRoot,
          ...claudeCredentialLocation(state, homeDirectory),
          sourceStore: source.storePath!,
          sourceAccountId: source.id,
          targetStore: target.storePath!,
          targetAccountId: target.id,
          ...((source.lastUsage?.email ?? current?.email)
            ? { expectedEmail: source.lastUsage?.email ?? current!.email! }
            : {}),
          ...(source.lastUsage?.accountUuid
            ? { expectedAccountUuid: source.lastUsage.accountUuid }
            : {}),
          resolveSource: async (identity) => {
            // No identity is a terminal logout, never a new account.
            if (!hasIdentity(identity))
              throw new ClaudeCredentialSwitchError(
                "Claude active account changed outside the application.",
              );
            // A terminal login as an account we already know reuses its keeper's store:
            // the live token supersedes whatever stale copy it holds.
            const known = keeperOf(state.accounts, identity, source.id);
            if (known) {
              const reused = await registry.ensureClaudeStore(known.id);
              return { accountId: reused.id, store: reused.storePath! };
            }
            const external = await registry.createManaged({
              driver: "claudeAgent",
              label: identity.email ?? "Terminal account",
              sharedHomePath: state.sharedHomePath,
              sourceConfigPath: state.sourceConfigPath,
            });
            return {
              accountId: external.id,
              store: external.homePath,
              discard: async () => {
                await NodeFSP.rm(external.homePath, { recursive: true, force: true });
                await registry.discardPending(external.id);
              },
            };
          },
          commit: (result) => commitClaudeSwitch(registry, result),
        }),
      );
      checkoutGeneration.claudeAgent++;
      cache.forget(ProviderAccountId.make(source.id));
      cache.forget(ProviderAccountId.make(target.id));
      hotSwitchUsage.switched({
        toAccountId: target.id,
        toEmail: target.lastUsage?.email,
        toWorkspaceId: target.lastUsage?.workspaceId,
        toStored: target.lastUsage?.usage,
        previous: [current?.usage, source.lastUsage?.usage],
        now: yield* Clock.currentTimeMillis,
      });
      yield* refreshClaudeSnapshot;
      return yield* list();
    }
    yield* io(() =>
      registry.prepareSwitch(
        entry.driver,
        state.currentHome,
        state.sharedHome,
        entry.id,
        state.settings.homePath,
      ),
    );
    if (entry.driver === "codex" && entry.kind === "managed") {
      yield* io(() =>
        materializeCodexAccountHome({
          homePath: entry.homePath,
          sharedHomePath: state.sharedHomePath,
        }),
      );
    }
    const current = (yield* list()).groups
      .find((group) => group.driver === entry.driver)
      ?.accounts.find((account) => account.active);
    if (current && current.status !== "pending") {
      const checkedAt = current.usage?.checkedAt ?? DateTime.formatIso(yield* DateTime.now);
      const previous = yield* io(() => registry.get(current.id));
      yield* io(() =>
        registry.update(current.id, {
          status: current.status,
          lastUsage: {
            ...previous.lastUsage,
            checkedAt,
            ...(current.email ? { email: current.email } : {}),
            ...(current.plan ? { plan: current.plan } : {}),
            ...(current.usage ? { usage: current.usage } : {}),
          },
        }),
      );
      cache.forget(current.id);
    }
    yield* switcher.switchAccount({
      driver: entry.driver,
      homePath: entry.homePath,
      directMode: entry.homePath === "",
      ...(input.interruptRunning === undefined ? {} : { interruptRunning: input.interruptRunning }),
    });
    checkoutGeneration[entry.driver]++;
    if (entry.driver === "antigravity") {
      // The lightweight health check cannot authenticate a newly selected Google profile.
      const instance = yield* instances.getInstance(agyId);
      if (instance?.refreshModels)
        yield* instance.refreshModels().pipe(Effect.ignore, Effect.forkIn(scope));
    }
    return yield* list();
  });

  const switchAccount = Effect.fn("providerAccounts.switch")(function* (
    input: ProviderAccountsSwitchInput,
  ) {
    const before = yield* registryEffect.pipe(
      Effect.flatMap((registry) => io(() => registry.get(input.accountId))),
    );
    const previousState = yield* groupState(before.driver);
    const wasActive = previousState.activeAccountId === before.id;
    const previous = previousState.accounts.find(
      (entry) => entry.id === previousState.activeAccountId,
    );
    const switchRecord = {
      driver: before.driver,
      toAccountId: ProviderAccountId.make(before.id),
      ...(previous ? { fromAccountId: ProviderAccountId.make(previous.id) } : {}),
      labels: { to: before.label, ...(previous ? { from: previous.label } : {}) },
    };
    const snapshot = yield* switchAccountUnlocked(input).pipe(
      Effect.tapError((error) =>
        error._tag === "ProviderAccountError"
          ? recordActivity({
              ...switchRecord,
              kind: "switch.failed",
              reason: error.message,
              outcome: "failed",
            })
          : Effect.void,
      ),
    );
    const group = snapshot.groups.find((entry) => entry.activeAccountId === input.accountId)!;
    // A manual switch is just a switch: the next evaluation uses the new account's numbers.
    // Its time only delays proactive rebalancing, so auto-switch can't revert it right away.
    if (!wasActive) {
      const registry = yield* registryEffect;
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* io(() => registry.updateAutoSwitch(group.driver, { lastManualSwitchAt: at }));
      yield* recordActivity({ ...switchRecord, kind: "switch.manual", outcome: "ok" });
    }
    if (autoSwitch) {
      yield* autoSwitch.clear(group.driver);
      yield* autoSwitch.notify(group.driver);
    }
    yield* changed(group.driver);
    return yield* list();
  }, mutation.withPermit);

  const rename = Effect.fn("providerAccounts.rename")(function* (input: {
    accountId: ProviderAccountId;
    label: string;
  }) {
    const registry = yield* registryEffect;
    const previous = yield* io(() => registry.get(input.accountId));
    yield* requireAllowed(previous.driver);
    const entry = yield* io(() => registry.rename(input.accountId, input.label));
    if (entry.label !== previous.label)
      yield* recordActivity({
        driver: entry.driver,
        kind: "account.renamed",
        accountId: input.accountId,
        labels: { from: previous.label, to: entry.label },
        outcome: "ok",
      });
    yield* changed(entry.driver);
    return yield* list();
  }, mutation.withPermit);

  const remove = Effect.fn("providerAccounts.remove")(function* (input: {
    accountId: ProviderAccountId;
  }) {
    const registry = yield* registryEffect;
    const entry = yield* io(() => registry.get(input.accountId));
    yield* requireAllowed(entry.driver);
    if (entry.driver === "claudeAgent") {
      yield* requireClaudeReady();
      yield* reconcileClaudeUnlocked();
    }
    const state = yield* groupState(entry.driver);
    const active = entry.id === state.activeAccountId;
    // An active Claude duplicate hands the selection to the account it duplicates. The active
    // home already holds that identity's token and the duplicate's store is checked out, so
    // no credential moves; the kept account's stale store copy is superseded on its next switch.
    const handOff =
      active && entry.driver === "claudeAgent" && !state.warning
        ? claudeGroupOf(yield* list())?.accounts.find((account) => account.id === entry.id)
            ?.duplicateOf
        : undefined;
    if (
      entry.kind === "default" ||
      (active && !handOff) ||
      login.isBusy(entry.id) ||
      (handOff && login.isBusy(handOff))
    )
      return yield* new ProviderAccountError({
        message: "Default, active, or signing-in accounts cannot be removed.",
      });
    const removeProfile = Effect.gen(function* () {
      if (entry.kind === "managed") {
        const account = {
          accountId: entry.id,
          driver: entry.driver,
          homePath: entry.homePath,
          existing: true,
          binaryPath: state.settings.binaryPath,
          environment: state.environment,
          cwd: config.cwd,
        };
        yield* io(() => login.logout(account));
        if (handOff) {
          yield* io(() => registry.setClaudeActiveAccount(handOff));
          // Same live credentials: keep the provider snapshot instead of masking it as stale.
          const observed = observedAccounts.get("claudeAgent");
          if (observed) observedAccounts.set("claudeAgent", { ...observed, id: handOff });
          checkoutGeneration.claudeAgent++;
          cache.forget(handOff);
        }
        yield* deleteManagedHome(account);
      }
      yield* io(() => registry.remove(input.accountId, state.currentHome));
    });
    yield* entry.driver === "antigravity"
      ? holds.exclusive([entry.id])(removeProfile)
      : removeProfile;
    yield* recordActivity({
      driver: entry.driver,
      kind: "account.removed",
      accountId: input.accountId,
      labels: { account: entry.label },
      outcome: "ok",
    });
    cache.forget(input.accountId);
    if (autoSwitch) yield* autoSwitch.notify(entry.driver);
    yield* changed(entry.driver);
    return yield* list();
  }, mutation.withPermit);

  const setAutoSwitch = Effect.fn("providerAccounts.setAutoSwitch")(function* (
    input: ProviderAccountsSetAutoSwitchInput,
  ) {
    yield* requireAllowed(input.driver);
    const registry = yield* registryEffect;
    const before = yield* io(() => registry.getAutoSwitch(input.driver));
    const after = yield* io(() =>
      registry.updateAutoSwitch(input.driver, {
        enabled: input.enabled,
        ...(input.thresholdPercent === undefined
          ? {}
          : { thresholdPercent: input.thresholdPercent }),
        ...(input.includeFableUsage === undefined
          ? {}
          : { includeFableUsage: input.includeFableUsage }),
        ...(input.antigravityQuotaPool ? { antigravityQuotaPool: input.antigravityQuotaPool } : {}),
        ...(input.weeklyThresholdPercent === undefined
          ? {}
          : { weeklyThresholdPercent: input.weeklyThresholdPercent }),
      }),
    );
    if (
      before.enabled !== after.enabled ||
      before.thresholdPercent !== after.thresholdPercent ||
      before.weeklyThresholdPercent !== after.weeklyThresholdPercent ||
      Boolean(before.includeFableUsage) !== Boolean(after.includeFableUsage) ||
      before.antigravityQuotaPool !== after.antigravityQuotaPool
    )
      yield* recordActivity({
        driver: input.driver,
        kind: "autoSwitch.settingsChanged",
        labels: {},
        settings: {
          enabled: after.enabled,
          ...(before.enabled === after.enabled ? {} : { enabledChanged: true }),
          thresholdPercent: after.thresholdPercent,
          weeklyThresholdPercent: after.weeklyThresholdPercent,
          ...(after.antigravityQuotaPool !== before.antigravityQuotaPool
            ? { antigravityQuotaPool: after.antigravityQuotaPool }
            : {}),
          ...(Boolean(before.includeFableUsage) === Boolean(after.includeFableUsage)
            ? {}
            : { includeFableUsage: after.includeFableUsage === true }),
        },
        outcome: "ok",
      });
    if (autoSwitch) {
      yield* autoSwitch.clear(input.driver);
      yield* autoSwitch.notify(input.driver);
    }
    yield* changed(input.driver);
    return yield* list();
  }, mutation.withPermit);

  const setWindowPrimer = Effect.fn("providerAccounts.setWindowPrimer")(function* (
    input: ProviderAccountsSetWindowPrimerInput,
  ) {
    yield* requireAllowed(input.driver);
    const registry = yield* registryEffect;
    const before = yield* io(() => registry.getWindowPrimer());
    yield* io(() => registry.updateWindowPrimer({ enabled: input.enabled }));
    if (before.enabled !== input.enabled)
      yield* recordActivity({
        driver: input.driver,
        kind: "windowPrimer.settingsChanged",
        labels: {},
        settings: { enabled: input.enabled, enabledChanged: true },
        outcome: "ok",
      });
    if (windowPrimer) yield* windowPrimer.clear;
    // Also re-evaluates the primer, which arms or stops its timer.
    yield* changed(input.driver);
    return yield* list();
  }, mutation.withPermit);

  const setAutoSwitchExcluded = Effect.fn("providerAccounts.setAutoSwitchExcluded")(function* (
    input: ProviderAccountsSetAutoSwitchExcludedInput,
  ) {
    const registry = yield* registryEffect;
    const previous = yield* io(() => registry.get(input.accountId));
    yield* requireAllowed(previous.driver);
    if ((previous.autoSwitchExcluded === true) !== input.excluded) {
      const entry = yield* io(() =>
        registry.setAutoSwitchExcluded(input.accountId, input.excluded),
      );
      yield* recordActivity({
        driver: entry.driver,
        kind: input.excluded ? "account.excluded" : "account.included",
        accountId: input.accountId,
        labels: { account: entry.label },
        outcome: "ok",
      });
    }
    // The next target (and the "Best option") may have changed.
    if (autoSwitch) yield* autoSwitch.notify(previous.driver);
    yield* changed(previous.driver);
    return yield* list();
  }, mutation.withPermit);

  const readActivity = (input: ProviderAccountsActivityInput) =>
    Effect.tryPromise({
      try: () => activity.read(input),
      catch: (cause) => new AccountStorageFailure({ cause }),
    }).pipe(
      Effect.catch(({ cause }) =>
        Effect.logWarning("Could not read the account activity log", {
          causeType: cause instanceof Error ? cause.name : typeof cause,
        }).pipe(
          Effect.andThen(
            Effect.fail(new ProviderAccountError({ message: "Couldn't read the activity log." })),
          ),
        ),
      ),
    );

  // V2 publishes after projection commit; re-evaluate pending rotations on completion.
  const idleChanges = threads.streamDomainEvents.pipe(
    Stream.filter(
      (event) =>
        event.type === "run.updated" ||
        event.type === "provider-session.detached" ||
        event.type === "provider-session.updated" ||
        event.type === "provider-thread.updated",
    ),
    Stream.catchCause((cause) =>
      Stream.fromEffect(Effect.logWarning("Account idle observation failed", { cause })).pipe(
        Stream.drain,
      ),
    ),
    Stream.flatMap(() =>
      Stream.fromIterable(
        (["claudeAgent", "codex", "antigravity"] as const).filter((driver) =>
          autoSwitch?.needsIdle(driver),
        ),
      ),
    ),
  );
  autoSwitch = yield* makeProviderAccountAutoSwitch({
    read: Effect.fn("providerAccounts.readAutoSwitch")(function* (driver) {
      yield* requireAllowed(driver);
      const registry = yield* registryEffect;
      const automatic = yield* io(() => registry.getAutoSwitch(driver));
      // Runs under the account mutation; never decide on an unreconciled terminal login.
      if (driver === "claudeAgent") yield* reconcileClaudeUnlocked();
      // list() without its idle reconcile, which the held mutation would skip anyway.
      const detailed = yield* listDetailed();
      const group = detailed.snapshot.groups.find((entry) => entry.driver === driver);
      if (!group)
        return yield* new ProviderAccountError({ message: "Provider accounts are unavailable." });
      const now = yield* Clock.currentTimeMillis;
      const probeBlocked = new Set<ProviderAccountId>();
      const probeWakeAt = new Map<ProviderAccountId, number>();
      for (const account of group.accounts) {
        if (account.active) continue;
        const entry = yield* io(() => registry.get(account.id));
        const previous = previousUsage(entry);
        // A recent successful measurement needs no probe; any other one is blocked when
        // the gate (floor, backoff, budget) would skip the policy's confirmation probe.
        const usage = account.usage;
        const confirmed =
          !previous?.lastFailureKind &&
          usage &&
          !usage.unavailable &&
          usage.windows.length > 0 &&
          usageConfirmed(
            usage,
            now,
            automatic.includeFableUsage,
            driver === "antigravity" ? (automatic.antigravityQuotaPool ?? "gemini") : undefined,
          );
        if (
          !confirmed &&
          !cache.canProbe(
            account.id,
            now,
            previous,
            true,
            driver === "antigravity" ? (automatic.antigravityQuotaPool ?? "gemini") : undefined,
          )
        ) {
          probeBlocked.add(account.id);
          probeWakeAt.set(
            account.id,
            cache.nextAllowedAt(
              account.id,
              now,
              previous,
              true,
              driver === "antigravity" ? (automatic.antigravityQuotaPool ?? "gemini") : undefined,
            ),
          );
        }
      }
      return {
        config: automatic,
        group,
        probeBlocked,
        probeWakeAt,
        activeUsageLive: detailed.activeUsageLive.get(driver) ?? false,
        loginInProgress: group.accounts
          .filter((account) => login.isBusy(account.id))
          .map((account) => account.id),
      };
    }),
    // The policy asks only for the accounts it needs confirmed, so the staleness TTL is
    // skipped; the floor, backoff, and shared budget still gate every probe.
    refresh: (accountIds) =>
      refreshUsageMeasured({ accountIds, force: true }, false).pipe(
        Effect.map(({ measured }) => accountIds.filter((id) => measured.has(id))),
      ),
    refreshActive: (driver) =>
      refreshInstanceLive(defaultInstanceIdForDriver(ProviderDriverKind.make(driver))),
    switchAccount: (accountId) => switchAccountUnlocked({ accountId, interruptRunning: false }),
    persistLastSwitch: Effect.fn("providerAccounts.persistLastSwitch")(
      function* (driver, lastSwitch) {
        const registry = yield* registryEffect;
        yield* io(() => registry.updateAutoSwitch(driver, { lastSwitch }));
      },
    ),
    withMutation: mutation.withPermit,
    providerChanges: providers.streamChanges,
    idleChanges,
    publish: (event) =>
      PubSub.publish(autoEvents, event).pipe(
        Effect.andThen(event._tag === "switched" ? changed(event.driver) : Effect.void),
        Effect.asVoid,
      ),
    recordSwitch: (event) =>
      recordActivity({
        driver: event.driver,
        kind: event.outcome === "ok" ? "switch.auto" : "switch.failed",
        fromAccountId: event.from.id,
        toAccountId: event.to.id,
        labels: { from: event.from.label, to: event.to.label },
        trigger: event.trigger,
        ...(event.outcome === "ok"
          ? { reason: event.summary, message: event.reason }
          : { reason: event.error ?? "The switch failed.", message: event.summary }),
        outcome: event.outcome,
      }),
  });

  const primeFailureMessages: Record<ClaudeWindowPrimeFailure, string> = {
    signedOut: "Claude reported the account as signed out.",
    rateLimited: "Claude is rate limiting this account.",
    timeout: "Claude didn't answer within a minute.",
    failed: "Claude returned an error.",
  };
  const primeActivityReasons: Record<ClaudeWindowPrimeFailure, string> = {
    signedOut: "Signed out",
    rateLimited: "Rate-limited by Claude",
    timeout: "No answer within a minute",
    failed: "Claude returned an error",
  };
  // Credentials that would bill the request elsewhere instead of starting a subscription window.
  const apiBillingKeys = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
  ];
  /**
   * Validates under the account mutation and takes the account's hold in the caller's scope,
   * so no credential move or checkout can interleave with the returned request.
   */
  const primeClaudeWindow = Effect.fn("providerAccounts.primeClaudeWindow")(function* (
    account: ProviderAccount,
  ) {
    yield* requireClaudeReady();
    yield* reconcileClaudeUnlocked();
    const state = yield* groupState("claudeAgent");
    if (state.warning) return yield* new ProviderAccountError({ message: state.warning });
    if (login.isBusy(account.id))
      return yield* new ProviderAccountError({ message: "A sign-in is running." });
    const registry = yield* registryEffect;
    const entry = yield* io(() => registry.get(account.id));
    const active = state.activeAccountId === entry.id;
    // Never a checked-out store: the active account is primed through the active home.
    const home = active
      ? state.currentHome
      : (entry.storePath ?? (entry.kind === "managed" ? entry.homePath : undefined));
    if (!home || (!active && NodePath.resolve(home) === NodePath.resolve(state.currentHome)))
      return yield* new ProviderAccountError({ message: "Its saved login wasn't found." });
    const launch = claudeWindowPrimeLaunch({
      active,
      homePath: home,
      configuredHomePath: state.settings.homePath,
      binaryPath: state.settings.binaryPath,
      environment: state.environment,
      stateDir: config.stateDir,
    });
    yield* io(() => NodeFSP.mkdir(launch.cwd, { recursive: true, mode: 0o700 }));
    yield* holds.sharedScoped(entry.id);
    return Effect.gen(function* () {
      const result = yield* Effect.promise((signal) => runPrime(launch, { signal }));
      if (!result.ok) {
        // Only the classified reason; prompts and CLI output are never logged.
        yield* Effect.logWarning("Claude window start failed", { reason: result.reason, active });
        yield* recordActivity({
          driver: "claudeAgent",
          kind: "window.failed",
          accountId: account.id,
          labels: { account: entry.label },
          reason: primeActivityReasons[result.reason],
          outcome: "failed",
        });
        return yield* new ProviderAccountError({ message: primeFailureMessages[result.reason] });
      }
      yield* Effect.logInfo("Started a Claude 5-hour window", { active });
      yield* recordActivity({
        driver: "claudeAgent",
        kind: "window.started",
        accountId: account.id,
        labels: { account: entry.label },
        outcome: "ok",
      });
    });
  });
  windowPrimer = yield* makeProviderAccountWindowPrimer({
    read: Effect.fn("providerAccounts.readWindowPrimer")(function* () {
      const policyBlock = blockedReason("claudeAgent");
      if (policyBlock !== undefined)
        return {
          enabled: false,
          group: undefined,
          primedAt: new Map<ProviderAccountId, number>(),
          loginInProgress: [],
          probeAllowedAt: () => 0,
          blocked: policyBlock,
        };
      const registry = yield* registryEffect;
      const primer = yield* io(() => registry.getWindowPrimer());
      const group = claudeGroupOf(yield* list());
      const state = yield* groupState("claudeAgent");
      const now = yield* Clock.currentTimeMillis;
      const previous = new Map<ProviderAccountId, AccountUsage | undefined>();
      for (const account of group?.accounts ?? []) {
        if (account.active) continue;
        const entry = yield* io(() => registry.get(account.id));
        previous.set(account.id, previousUsage(entry));
      }
      const billing = apiBillingKeys.filter((key) => Boolean(state.environment[key]));
      const blocked =
        state.warning ??
        (billing.length > 0
          ? `Paused: ${billing.join(", ")} in Claude's environment would bill that instead of starting a subscription window.`
          : undefined);
      return {
        enabled: primer.enabled,
        group,
        primedAt: new Map(
          Object.entries(primer.primedAt ?? {}).map(([id, at]) => [ProviderAccountId.make(id), at]),
        ),
        loginInProgress: (group?.accounts ?? [])
          .filter((account) => login.isBusy(account.id))
          .map((account) => account.id),
        probeAllowedAt: (accountId: ProviderAccountId, force: boolean) =>
          previous.has(accountId)
            ? cache.nextAllowedAt(accountId, now, previous.get(accountId), force)
            : 0,
        ...(blocked ? { blocked } : {}),
      };
    }),
    refresh: (account, force) =>
      account.active
        ? refreshInstanceLive(claudeInstanceId)
        : refreshUsage({ accountIds: [account.id], force }),
    // A start that can't even be sent (signed in elsewhere, no saved login) is a failure too.
    prime: (account) =>
      primeClaudeWindow(account).pipe(
        Effect.tapError((error) =>
          recordActivity({
            driver: "claudeAgent",
            kind: "window.failed",
            accountId: account.id,
            labels: { account: account.label },
            reason: error.message,
            outcome: "failed",
          }),
        ),
      ),
    persistPrimed: Effect.fn("providerAccounts.persistPrimed")(function* (accountId, at) {
      const registry = yield* registryEffect;
      yield* io(() => registry.updateWindowPrimer({ primed: { accountId, at } }));
    }),
    withMutation: mutation.withPermit,
    providerChanges: providers.streamChanges,
    publish: PubSub.publish(autoEvents, { _tag: "changed", driver: "claudeAgent" }).pipe(
      Effect.asVoid,
    ),
  });

  // A terminal login shows up in the next Claude snapshot; file it without waiting for a list.
  let lastClaudeSnapshotKey: string | undefined;
  let lastRejectedUsage: string | undefined;
  yield* providers.streamChanges.pipe(
    Stream.runForEach((all) => {
      const claude = all.find((item) => item.instanceId === claudeInstanceId);
      // A verifying probe may be followed by a runtime update before anything lists.
      hotSwitchUsage.observe(claude);
      const active = observedAccounts.get("claudeAgent")?.id;
      const verdict = claude && active ? hotSwitchUsage.resolve(active, claude) : undefined;
      const rejected =
        verdict?.live === false && verdict.reason === "previousAccount"
          ? claude?.usageLimits?.checkedAt
          : undefined;
      const warnRejected =
        rejected !== undefined && rejected !== lastRejectedUsage
          ? Effect.logWarning(
              "Ignored Claude usage that still reports the previous account's limits",
            )
          : Effect.void;
      if (rejected !== undefined) lastRejectedUsage = rejected;
      const key = claude && `${claude.checkedAt}:${claude.auth.status}:${claude.auth.email ?? ""}`;
      if (!key || key === lastClaudeSnapshotKey) return warnRejected;
      lastClaudeSnapshotKey = key;
      return warnRejected.pipe(
        Effect.andThen(
          mutation
            .withPermit(reconcileClaudeUnlocked())
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Reconciling the active Claude account failed", cause),
              ),
            ),
        ),
      );
    }),
    Effect.forkIn(scope),
  );

  return {
    list,
    refreshUsage,
    setAutoSwitch,
    setWindowPrimer,
    setAutoSwitchExcluded,
    activity: readActivity,
    autoSwitchEvents: Stream.fromPubSub(autoEvents),
    startLogin,
    switchAccount,
    rename,
    remove,
    submitLoginCode: (owner: string, input: { loginId: string; code: string }) =>
      io(() => login.submitCode(owner, input.loginId, input.code)),
    cancelLogin: (owner: string, input: { loginId: string }) =>
      io(() => login.cancel(owner, input.loginId)),
  };
});

export class ProviderAccountsService extends Context.Service<
  ProviderAccountsService,
  Effect.Success<ReturnType<typeof make>>
>()("t3/provider/accounts/ProviderAccountsService") {
  static readonly layer = Layer.effect(ProviderAccountsService, make());
  static readonly layerWithLogin = (
    createLogin: CreateLogin,
    probe?: typeof probeAccountUsage,
    runPrime?: typeof runClaudeWindowPrime,
  ) => Layer.effect(ProviderAccountsService, make(createLogin, probe, runPrime));
}
