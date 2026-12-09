/** Environment-owned saved accounts for the default Claude, Codex and Antigravity instances. */
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ServerProviderUsageLimits } from "./providerUsageLimits.ts";

export const ProviderAccountId = TrimmedNonEmptyString.pipe(Schema.brand("ProviderAccountId"));
export type ProviderAccountId = typeof ProviderAccountId.Type;

export const ProviderAccountDriver = Schema.Literals(["claudeAgent", "codex", "antigravity"]);
export type ProviderAccountDriver = typeof ProviderAccountDriver.Type;

// Only display metadata crosses the wire; credential files remain in the account home.
export const ProviderAccount = Schema.Struct({
  id: ProviderAccountId,
  driver: ProviderAccountDriver,
  label: TrimmedNonEmptyString,
  kind: Schema.Literals(["default", "managed", "external"]),
  email: Schema.optional(TrimmedNonEmptyString),
  plan: Schema.optional(TrimmedNonEmptyString),
  status: Schema.Literals(["ready", "pending", "signedOut", "error"]),
  active: Schema.Boolean,
  usage: Schema.optional(ServerProviderUsageLimits),
  usageRefresh: Schema.optional(
    Schema.Struct({
      nextAllowedAt: Schema.optional(IsoDateTime),
      rateLimited: Schema.optional(Schema.Boolean),
    }),
  ),
  message: Schema.optional(TrimmedNonEmptyString),
  /**
   * The active account's live usage isn't confirmed as its own yet (right after a hot switch);
   * `usage` holds its saved numbers meanwhile.
   */
  usagePending: Schema.optional(Schema.Literal(true)),
  /** Set on a saved account signed in as the same identity as this (kept) account. */
  duplicateOf: Schema.optional(ProviderAccountId),
  /** Auto-switch never moves to this account; a manual switch still can. Absent means false. */
  autoSwitchExcluded: Schema.optional(Schema.Boolean),
});
export type ProviderAccount = typeof ProviderAccount.Type;

export const ProviderAccountAutoSwitchTrigger = Schema.Literals([
  "session",
  "weekly",
  "signedOut",
  "expiring",
]);
export type ProviderAccountAutoSwitchTrigger = typeof ProviderAccountAutoSwitchTrigger.Type;

export const ProviderAccountAutoSwitchLastSwitch = Schema.Struct({
  at: IsoDateTime,
  fromAccountId: ProviderAccountId,
  toAccountId: ProviderAccountId,
  trigger: ProviderAccountAutoSwitchTrigger,
  reason: TrimmedNonEmptyString,
});
export type ProviderAccountAutoSwitchLastSwitch = typeof ProviderAccountAutoSwitchLastSwitch.Type;

export const ProviderAccountAutoSwitchThresholdPercent = Schema.Int.check(
  Schema.isBetween({ minimum: 5, maximum: 50 }),
);
export type ProviderAccountAutoSwitchThresholdPercent =
  typeof ProviderAccountAutoSwitchThresholdPercent.Type;

/** Weekly quota left at which auto-switch moves on, kept low so weekly quota gets used up. */
export const ProviderAccountAutoSwitchWeeklyThresholdPercent = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 25 }),
);
export type ProviderAccountAutoSwitchWeeklyThresholdPercent =
  typeof ProviderAccountAutoSwitchWeeklyThresholdPercent.Type;

export const AntigravityQuotaPool = Schema.Literals(["gemini", "thirdParty", "all"]);
export type AntigravityQuotaPool = typeof AntigravityQuotaPool.Type;

export const ProviderAccountAutoSwitch = Schema.Struct({
  enabled: Schema.Boolean,
  thresholdPercent: ProviderAccountAutoSwitchThresholdPercent,
  weeklyThresholdPercent: ProviderAccountAutoSwitchWeeklyThresholdPercent,
  state: Schema.Literals(["off", "watching", "pending", "waiting", "paused"]),
  includeFableUsage: Schema.optional(Schema.Boolean),
  antigravityQuotaPool: Schema.optional(AntigravityQuotaPool),
  message: Schema.optional(TrimmedNonEmptyString),
  pendingTargetAccountId: Schema.optional(ProviderAccountId),
  wakeAt: Schema.optional(IsoDateTime),
  /** Every account is low, so each runs down to 1% of its weekly limit in turn. */
  endgame: Schema.optional(Schema.Literal(true)),
  lastSwitch: Schema.optional(ProviderAccountAutoSwitchLastSwitch),
});
export type ProviderAccountAutoSwitch = typeof ProviderAccountAutoSwitch.Type;

export const ProviderAccountAutoSwitchEvent = Schema.Union([
  Schema.TaggedStruct("changed", {
    driver: Schema.optional(ProviderAccountDriver),
    /** Set when only the activity log changed; the account list is unchanged. */
    activity: Schema.optional(Schema.Literal(true)),
  }),
  Schema.TaggedStruct("switched", {
    driver: ProviderAccountDriver,
    fromAccountId: ProviderAccountId,
    toAccountId: ProviderAccountId,
    toLabel: TrimmedNonEmptyString,
    trigger: ProviderAccountAutoSwitchTrigger,
    reason: TrimmedNonEmptyString,
    at: IsoDateTime,
  }),
  Schema.TaggedStruct("pending", {
    driver: ProviderAccountDriver,
    toAccountId: ProviderAccountId,
    toLabel: TrimmedNonEmptyString,
    runningTurnCount: NonNegativeInt,
    reason: TrimmedNonEmptyString,
  }),
  Schema.TaggedStruct("blocked", {
    driver: ProviderAccountDriver,
    reason: TrimmedNonEmptyString,
  }),
]);
export type ProviderAccountAutoSwitchEvent = typeof ProviderAccountAutoSwitchEvent.Type;

/** Claude only: sends a tiny Haiku request when an account's 5-hour window can start. */
export const ProviderAccountWindowPrimer = Schema.Struct({
  enabled: Schema.Boolean,
  lastPrimedAt: Schema.optional(IsoDateTime),
  lastPrimedAccountId: Schema.optional(ProviderAccountId),
  nextPrimeAt: Schema.optional(IsoDateTime),
  nextPrimeAccountId: Schema.optional(ProviderAccountId),
  /** Safe, user-facing reason when a start failed or starting is paused. */
  message: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderAccountWindowPrimer = typeof ProviderAccountWindowPrimer.Type;

export const ProviderAccountGroup = Schema.Struct({
  driver: ProviderAccountDriver,
  switchMode: Schema.Literals(["hot", "restart"]),
  instanceId: ProviderInstanceId,
  activeAccountId: Schema.optional(ProviderAccountId),
  accounts: Schema.Array(ProviderAccount),
  autoSwitch: ProviderAccountAutoSwitch,
  /** Where auto-switch would move next, whether or not it is on; the "Best option" badge. */
  nextAccountId: Schema.optional(ProviderAccountId),
  /** Set when a switch to `nextAccountId` is due now, not only once the active account runs low. */
  nextAccountDue: Schema.optional(Schema.Literal(true)),
  windowPrimer: Schema.optional(ProviderAccountWindowPrimer),
  warning: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderAccountGroup = typeof ProviderAccountGroup.Type;

export const ProviderAccountsSnapshot = Schema.Struct({
  groups: Schema.Array(ProviderAccountGroup),
});
export type ProviderAccountsSnapshot = typeof ProviderAccountsSnapshot.Type;

export const ProviderAccountLoginEvent = Schema.Union([
  Schema.TaggedStruct("started", {
    loginId: TrimmedNonEmptyString,
    accountId: ProviderAccountId,
  }),
  Schema.TaggedStruct("browser", {
    url: TrimmedNonEmptyString,
    needsCode: Schema.Literal(true),
  }),
  Schema.TaggedStruct("deviceCode", {
    url: TrimmedNonEmptyString,
    userCode: TrimmedNonEmptyString,
  }),
  Schema.TaggedStruct("verifying", {}),
  Schema.TaggedStruct("completed", {
    accountId: ProviderAccountId,
    email: Schema.optional(TrimmedNonEmptyString),
  }),
  Schema.TaggedStruct("failed", { message: TrimmedNonEmptyString }),
]);
export type ProviderAccountLoginEvent = typeof ProviderAccountLoginEvent.Type;

export const ProviderAccountActivityKind = Schema.Literals([
  "switch.manual",
  "switch.auto",
  "switch.failed",
  "window.started",
  "window.failed",
  "login.added",
  "login.reauthenticated",
  "login.failed",
  "account.removed",
  "account.renamed",
  "account.excluded",
  "account.included",
  "terminal.login",
  "terminal.logout",
  "autoSwitch.settingsChanged",
  "windowPrimer.settingsChanged",
  "usage.rateLimited",
  "recovery.abandonedJournal",
]);
export type ProviderAccountActivityKind = typeof ProviderAccountActivityKind.Type;

/** One thing the account switcher did. Labels are snapshots, so removed accounts still read. */
export const ProviderAccountActivityEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  at: IsoDateTime,
  driver: ProviderAccountDriver,
  kind: ProviderAccountActivityKind,
  accountId: Schema.optional(ProviderAccountId),
  fromAccountId: Schema.optional(ProviderAccountId),
  toAccountId: Schema.optional(ProviderAccountId),
  labels: Schema.Struct({
    account: Schema.optional(TrimmedNonEmptyString),
    from: Schema.optional(TrimmedNonEmptyString),
    to: Schema.optional(TrimmedNonEmptyString),
  }),
  trigger: Schema.optional(ProviderAccountAutoSwitchTrigger),
  /** Short, user-facing detail shown next to the sentence. */
  reason: Schema.optional(TrimmedNonEmptyString),
  /** Longer explanation, such as the full auto-switch reasoning or an error message. */
  message: Schema.optional(TrimmedNonEmptyString),
  /** Settings entries: the values after the change. */
  settings: Schema.optional(
    Schema.Struct({
      enabled: Schema.Boolean,
      enabledChanged: Schema.optional(Schema.Boolean),
      includeFableUsage: Schema.optional(Schema.Boolean),
      antigravityQuotaPool: Schema.optional(AntigravityQuotaPool),
      thresholdPercent: Schema.optional(NonNegativeInt),
      weeklyThresholdPercent: Schema.optional(NonNegativeInt),
    }),
  ),
  /** Terminal sign-ins: the login was saved as a new account. */
  created: Schema.optional(Schema.Boolean),
  outcome: Schema.Literals(["ok", "failed", "skipped"]),
});
export type ProviderAccountActivityEntry = typeof ProviderAccountActivityEntry.Type;

export const PROVIDER_ACCOUNT_ACTIVITY_MAX_LIMIT = 500;

// Peers before Antigravity only decode the two original driver literals.
const supportedAccountGroups = { includeAntigravity: Schema.optional(Schema.Boolean) };

export const ProviderAccountsActivityInput = Schema.Struct({
  ...supportedAccountGroups,
  driver: Schema.optional(ProviderAccountDriver),
  /** Defaults to 100. */
  limit: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: PROVIDER_ACCOUNT_ACTIVITY_MAX_LIMIT }),
    ),
  ),
  /** Entry id to continue after (older entries). */
  before: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderAccountsActivityInput = typeof ProviderAccountsActivityInput.Type;

export const ProviderAccountsActivityResult = Schema.Struct({
  /** Newest first. */
  entries: Schema.Array(ProviderAccountActivityEntry),
  nextCursor: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderAccountsActivityResult = typeof ProviderAccountsActivityResult.Type;

export class ProviderAccountError extends Schema.TaggedError<ProviderAccountError>()(
  "ProviderAccountError",
  { message: Schema.String },
) {}

export class ProviderAccountBusyError extends Schema.TaggedError<ProviderAccountBusyError>()(
  "ProviderAccountBusyError",
  { runningTurnCount: NonNegativeInt },
) {}

export const ProviderAccountsListInput = Schema.Struct(supportedAccountGroups);
export type ProviderAccountsListInput = typeof ProviderAccountsListInput.Type;
export const ProviderAccountsRefreshUsageInput = Schema.Struct({
  ...supportedAccountGroups,
  accountIds: Schema.optional(Schema.Array(ProviderAccountId)),
  force: Schema.optional(Schema.Boolean),
});
export type ProviderAccountsRefreshUsageInput = typeof ProviderAccountsRefreshUsageInput.Type;
export const ProviderAccountsStartLoginInput = Schema.Struct({
  driver: ProviderAccountDriver,
  accountId: Schema.optional(ProviderAccountId),
  label: Schema.optional(TrimmedNonEmptyString),
  email: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderAccountsStartLoginInput = typeof ProviderAccountsStartLoginInput.Type;
export const ProviderAccountsSubmitLoginCodeInput = Schema.Struct({
  loginId: TrimmedNonEmptyString,
  code: TrimmedNonEmptyString,
});
export type ProviderAccountsSubmitLoginCodeInput = typeof ProviderAccountsSubmitLoginCodeInput.Type;
export const ProviderAccountsCancelLoginInput = Schema.Struct({ loginId: TrimmedNonEmptyString });
export type ProviderAccountsCancelLoginInput = typeof ProviderAccountsCancelLoginInput.Type;
export const ProviderAccountsSwitchInput = Schema.Struct({
  ...supportedAccountGroups,
  accountId: ProviderAccountId,
  interruptRunning: Schema.optional(Schema.Boolean),
});
export type ProviderAccountsSwitchInput = typeof ProviderAccountsSwitchInput.Type;
export const ProviderAccountsRenameInput = Schema.Struct({
  ...supportedAccountGroups,
  accountId: ProviderAccountId,
  label: TrimmedNonEmptyString,
});
export type ProviderAccountsRenameInput = typeof ProviderAccountsRenameInput.Type;
export const ProviderAccountsRemoveInput = Schema.Struct({
  ...supportedAccountGroups,
  accountId: ProviderAccountId,
});
export type ProviderAccountsRemoveInput = typeof ProviderAccountsRemoveInput.Type;

export const ProviderAccountsSetAutoSwitchInput = Schema.Struct({
  ...supportedAccountGroups,
  driver: ProviderAccountDriver,
  enabled: Schema.Boolean,
  thresholdPercent: Schema.optional(ProviderAccountAutoSwitchThresholdPercent),
  weeklyThresholdPercent: Schema.optional(ProviderAccountAutoSwitchWeeklyThresholdPercent),
  includeFableUsage: Schema.optional(Schema.Boolean),
  antigravityQuotaPool: Schema.optional(AntigravityQuotaPool),
});
export type ProviderAccountsSetAutoSwitchInput = typeof ProviderAccountsSetAutoSwitchInput.Type;
export const ProviderAccountsSetWindowPrimerInput = Schema.Struct({
  ...supportedAccountGroups,
  driver: Schema.Literal("claudeAgent"),
  enabled: Schema.Boolean,
});
export type ProviderAccountsSetWindowPrimerInput = typeof ProviderAccountsSetWindowPrimerInput.Type;
export const ProviderAccountsSetAutoSwitchExcludedInput = Schema.Struct({
  ...supportedAccountGroups,
  accountId: ProviderAccountId,
  excluded: Schema.Boolean,
});
export type ProviderAccountsSetAutoSwitchExcludedInput =
  typeof ProviderAccountsSetAutoSwitchExcludedInput.Type;
export const ProviderAccountsAutoSwitchEventsInput = Schema.Struct(supportedAccountGroups);
export type ProviderAccountsAutoSwitchEventsInput =
  typeof ProviderAccountsAutoSwitchEventsInput.Type;

export const PROVIDER_ACCOUNTS_METHODS = {
  providerAccountsSetAutoSwitch: "providerAccounts.setAutoSwitch",
  providerAccountsSetWindowPrimer: "providerAccounts.setWindowPrimer",
  providerAccountsAutoSwitchEvents: "providerAccounts.autoSwitchEvents",
  providerAccountsList: "providerAccounts.list",
  providerAccountsRefreshUsage: "providerAccounts.refreshUsage",
  providerAccountsStartLogin: "providerAccounts.startLogin",
  providerAccountsSubmitLoginCode: "providerAccounts.submitLoginCode",
  providerAccountsCancelLogin: "providerAccounts.cancelLogin",
  providerAccountsSwitch: "providerAccounts.switch",
  providerAccountsRename: "providerAccounts.rename",
  providerAccountsRemove: "providerAccounts.remove",
  providerAccountsActivity: "providerAccounts.activity",
  providerAccountsSetAutoSwitchExcluded: "providerAccounts.setAutoSwitchExcluded",
} as const;

const ProviderAccountsRpcError = Schema.Union([
  ProviderAccountError,
  EnvironmentAuthorizationError,
]);

export const WsProviderAccountsListRpc = Rpc.make(PROVIDER_ACCOUNTS_METHODS.providerAccountsList, {
  payload: ProviderAccountsListInput,
  success: ProviderAccountsSnapshot,
  error: ProviderAccountsRpcError,
});
export const WsProviderAccountsRefreshUsageRpc = Rpc.make(
  PROVIDER_ACCOUNTS_METHODS.providerAccountsRefreshUsage,
  {
    payload: ProviderAccountsRefreshUsageInput,
    success: ProviderAccountsSnapshot,
    error: ProviderAccountsRpcError,
  },
);
export const WsProviderAccountsStartLoginRpc = Rpc.make(
  PROVIDER_ACCOUNTS_METHODS.providerAccountsStartLogin,
  {
    payload: ProviderAccountsStartLoginInput,
    success: ProviderAccountLoginEvent,
    error: ProviderAccountsRpcError,
    stream: true,
  },
);
export const WsProviderAccountsSubmitLoginCodeRpc = Rpc.make(
  PROVIDER_ACCOUNTS_METHODS.providerAccountsSubmitLoginCode,
  { payload: ProviderAccountsSubmitLoginCodeInput, error: ProviderAccountsRpcError },
);
export const WsProviderAccountsCancelLoginRpc = Rpc.make(
  PROVIDER_ACCOUNTS_METHODS.providerAccountsCancelLogin,
  { payload: ProviderAccountsCancelLoginInput, error: ProviderAccountsRpcError },
);
export const WsProviderAccountsSwitchRpc = Rpc.make(
  PROVIDER_ACCOUNTS_METHODS.providerAccountsSwitch,
  {
    payload: ProviderAccountsSwitchInput,
    success: ProviderAccountsSnapshot,
    error: Schema.Union([ProviderAccountsRpcError, ProviderAccountBusyError]),
  },
);
export const WsProviderAccountsRenameRpc = Rpc.make(
  PROVIDER_ACCOUNTS_METHODS.providerAccountsRename,
  {
    payload: ProviderAccountsRenameInput,
    success: ProviderAccountsSnapshot,
    error: ProviderAccountsRpcError,
  },
);
export const WsProviderAccountsRemoveRpc = Rpc.make(
  PROVIDER_ACCOUNTS_METHODS.providerAccountsRemove,
  {
    payload: ProviderAccountsRemoveInput,
    success: ProviderAccountsSnapshot,
    error: ProviderAccountsRpcError,
  },
);

export const WsProviderAccountsSetAutoSwitchRpc = Rpc.make(
  PROVIDER_ACCOUNTS_METHODS.providerAccountsSetAutoSwitch,
  {
    payload: ProviderAccountsSetAutoSwitchInput,
    success: ProviderAccountsSnapshot,
    error: ProviderAccountsRpcError,
  },
);
export const WsProviderAccountsSetWindowPrimerRpc = Rpc.make(
  PROVIDER_ACCOUNTS_METHODS.providerAccountsSetWindowPrimer,
  {
    payload: ProviderAccountsSetWindowPrimerInput,
    success: ProviderAccountsSnapshot,
    error: ProviderAccountsRpcError,
  },
);
export const WsProviderAccountsAutoSwitchEventsRpc = Rpc.make(
  PROVIDER_ACCOUNTS_METHODS.providerAccountsAutoSwitchEvents,
  {
    payload: ProviderAccountsAutoSwitchEventsInput,
    success: ProviderAccountAutoSwitchEvent,
    error: ProviderAccountsRpcError,
    stream: true,
  },
);

export const WsProviderAccountsActivityRpc = Rpc.make(
  PROVIDER_ACCOUNTS_METHODS.providerAccountsActivity,
  {
    payload: ProviderAccountsActivityInput,
    success: ProviderAccountsActivityResult,
    error: ProviderAccountsRpcError,
  },
);
export const WsProviderAccountsSetAutoSwitchExcludedRpc = Rpc.make(
  PROVIDER_ACCOUNTS_METHODS.providerAccountsSetAutoSwitchExcluded,
  {
    payload: ProviderAccountsSetAutoSwitchExcludedInput,
    success: ProviderAccountsSnapshot,
    error: ProviderAccountsRpcError,
  },
);

export const PROVIDER_ACCOUNTS_RPCS = [
  WsProviderAccountsSetAutoSwitchRpc,
  WsProviderAccountsSetWindowPrimerRpc,
  WsProviderAccountsAutoSwitchEventsRpc,
  WsProviderAccountsListRpc,
  WsProviderAccountsRefreshUsageRpc,
  WsProviderAccountsStartLoginRpc,
  WsProviderAccountsSubmitLoginCodeRpc,
  WsProviderAccountsCancelLoginRpc,
  WsProviderAccountsSwitchRpc,
  WsProviderAccountsRenameRpc,
  WsProviderAccountsRemoveRpc,
  WsProviderAccountsActivityRpc,
  WsProviderAccountsSetAutoSwitchExcludedRpc,
] as const;
