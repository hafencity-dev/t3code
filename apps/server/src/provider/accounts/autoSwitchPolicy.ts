// fork: pure, environment-owned account rotation policy.
import type {
  AntigravityQuotaPool,
  ProviderAccount,
  ProviderAccountId,
} from "@t3tools/contracts/providerAccounts";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import {
  accountGatingWindows,
  PRIMARY_WEEKLY_WINDOW_ID,
  hasMeasuredAntigravityQuota,
  hasNoSessionLimit,
  measuredAntigravityQuotaWindows,
  inactiveUsageStaleness,
  isFableWeeklyWindow,
} from "@t3tools/shared/fork/accountUsageWindows";

import { antigravityUsageWindowPool } from "@t3tools/shared/usageLimits";

const minute = 60_000;
const hour = 60 * minute;
const targetMarginPercent = 10;
/**
 * A target needs this many points of weekly quota above the weekly threshold, so a switch never
 * lands on an account that is due to switch away again right away.
 */
const weeklyTargetMarginPercent = 3;
/** A switch target measured longer ago than this is probed once before switching to it. */
export const AUTO_SWITCH_CONFIRM_MS = 10 * minute;
const proactiveDwellMs = 5 * minute;
const maxProbe = 2;
/** A reset settles this long before the new window shows up in usage. */
const resetGraceMs = minute;
/**
 * Endgame: once no account has weekly headroom by the normal rule, every account runs down to this
 * floor, in weekly-reset order, so the last few percent everywhere get used before anything stops.
 */
const endgameFloorPercent = 1;
/** An endgame target needs this many points above the floor. */
const endgameTargetMarginPercent = 1;

export interface AutoSwitchAccountView {
  readonly id: ProviderAccountId;
  readonly label: string;
  readonly driver?: ProviderAccount["driver"];
  readonly status: ProviderAccount["status"];
  readonly loginInProgress: boolean;
  /** A second saved copy of another account's login shares its quota, so it is never a target. */
  readonly duplicateOf?: ProviderAccountId | undefined;
  /** Excluded by the user: never a target, though auto-switch still moves away from it. */
  readonly autoSwitchExcluded?: boolean | undefined;
  readonly usage?: ServerProviderUsageLimits | undefined;
}

export interface AutoSwitchThresholds {
  /** Percent left on a 5-hour window at which the account counts as low. */
  readonly thresholdPercent: number;
  /** Percent left on a weekly (or monthly) window; low so weekly quota gets used up. */
  readonly weeklyThresholdPercent: number;
  readonly includeFableUsage?: boolean | undefined;
  readonly antigravityQuotaPool?: AntigravityQuotaPool | undefined;
}

/** Thresholds in effect; the endgame lowers the weekly one to the floor and its target margin. */
type AutoSwitchRules = AutoSwitchThresholds & { readonly endgame?: boolean };

const thresholdFor = (kind: ServerProviderUsageWindow["kind"], thresholds: AutoSwitchThresholds) =>
  kind === "session" ? thresholds.thresholdPercent : thresholds.weeklyThresholdPercent;

/** Whether any gating window of the active account is at its switch threshold. */
export function atAutoSwitchThreshold(
  windows: ReadonlyArray<Pick<ServerProviderUsageWindow, "id" | "kind" | "usedPercent">>,
  thresholds: AutoSwitchThresholds,
  driver?: ProviderAccount["driver"],
) {
  return accountGatingWindows(
    windows,
    thresholds.includeFableUsage,
    driver === "antigravity" ? (thresholds.antigravityQuotaPool ?? "gemini") : undefined,
  ).some(
    (window) =>
      window.kind !== "other" && 100 - window.usedPercent <= thresholdFor(window.kind, thresholds),
  );
}

export interface AutoSwitchInput {
  readonly now: number;
  readonly config: AutoSwitchThresholds & { readonly enabled: boolean };
  readonly active: AutoSwitchAccountView;
  readonly candidates: ReadonlyArray<AutoSwitchAccountView>;
  readonly probed: ReadonlySet<ProviderAccountId>;
  /**
   * Accounts the usage gate would not probe now. A stale one is skipped; a fresh one whose
   * confirmation probe is blocked is switched to on its stored numbers.
   */
  readonly probeBlocked?: ReadonlySet<ProviderAccountId>;
  readonly probeWakeAt?: ReadonlyMap<ProviderAccountId, number>;
  readonly recentAutoSwitchAts: ReadonlyArray<number>;
  readonly lastSwitchAt?: number;
  /** A manual switch delays only proactive rebalancing, like an automatic one. */
  readonly lastManualSwitchAt?: number;
  /** Names the provider in the "all accounts are down" status, e.g. `Claude`. */
  readonly providerLabel?: string;
}

export type AutoSwitchDecision =
  | {
      readonly kind: "switch";
      readonly targetAccountId: ProviderAccountId;
      readonly trigger: "session" | "weekly" | "signedOut" | "expiring";
      readonly reason: string;
      /** One short line for the activity log, e.g. `Weekly limit at 2% · b resets in 4d 13h`. */
      readonly summary: string;
      readonly endgame?: true;
    }
  | {
      readonly kind: "probe";
      readonly accountIds: ReadonlyArray<ProviderAccountId>;
      readonly reason: string;
    }
  | {
      readonly kind: "stay";
      readonly code: "healthy" | "allExhausted" | "noCandidates" | "dwell" | "circuitBreaker";
      readonly reason: string;
      readonly wakeAt?: number;
      /** Every account is low, so each runs down to the endgame floor in turn. */
      readonly endgame?: true;
    };

export function hasMeasuredUsage(
  driver: AutoSwitchAccountView["driver"],
  usage: ServerProviderUsageLimits | undefined,
  antigravityQuotaPool: AntigravityQuotaPool = "gemini",
) {
  if (driver === "antigravity") {
    return (
      usage !== undefined &&
      !usage.unavailable &&
      hasMeasuredAntigravityQuota(usage.windows, antigravityQuotaPool)
    );
  }
  return (
    usage !== undefined &&
    usage.unavailable === undefined &&
    usage.windows.some(
      (window) =>
        Number.isFinite(window.usedPercent) &&
        window.usedPercent >= 0 &&
        window.usedPercent <= 100 &&
        (driver !== "claudeAgent" ||
          window.kind === "session" ||
          (window.id === PRIMARY_WEEKLY_WINDOW_ID && window.kind === "weekly")),
    )
  );
}

function summarize(
  account: AutoSwitchAccountView,
  now: number,
  thresholds: AutoSwitchThresholds,
  probed: ReadonlySet<ProviderAccountId>,
  activeUsage?: ServerProviderUsageLimits,
) {
  const usable = account.usage?.unavailable?.reason !== "probeFailed";
  const { includeFableUsage } = thresholds;
  const quotaPool =
    account.driver === "antigravity" ? (thresholds.antigravityQuotaPool ?? "gemini") : undefined;
  const buckets =
    quotaPool === undefined
      ? accountGatingWindows(account.usage?.windows ?? [], includeFableUsage)
      : measuredAntigravityQuotaWindows(account.usage?.windows ?? [], quotaPool);
  // A fresh quota report for one model or time window cannot confirm headroom for another.
  const coversActive =
    quotaPool === undefined ||
    !activeUsage ||
    measuredAntigravityQuotaWindows(activeUsage.windows, quotaPool).every((required) =>
      buckets.some(
        (bucket) =>
          bucket.kind === required.kind &&
          antigravityUsageWindowPool(bucket) === antigravityUsageWindowPool(required),
      ),
    );
  const windows = buckets
    .filter((window) => window.kind !== "other")
    .map((window) => {
      const reset = window.resetsAt === undefined ? undefined : Date.parse(window.resetsAt);
      const expired =
        reset !== undefined &&
        reset <= now &&
        (quotaPool === undefined || reset > Date.parse(account.usage!.checkedAt));
      return {
        kind: window.kind,
        id: window.id,
        left: expired ? 100 : 100 - window.usedPercent,
        reset: reset !== undefined && reset <= now ? undefined : reset,
      };
    });
  const sessions = windows.filter((window) => window.kind === "session");
  const longs = windows.filter((window) => window.kind === "weekly" || window.kind === "monthly");
  const sessionLeft = Math.min(100, ...sessions.map((window) => window.left));
  const longLeft = Math.min(100, ...longs.map((window) => window.left));
  const sessionResetAt = Math.min(
    ...sessions
      .filter((window) => window.left === sessionLeft)
      .map((window) => window.reset ?? Infinity),
  );
  const blockers = windows.filter((window) => window.left <= thresholdFor(window.kind, thresholds));
  return {
    account,
    known: coversActive && hasMeasuredUsage(account.driver, account.usage, quotaPool),
    fresh:
      usable &&
      (probed.has(account.id) ||
        !inactiveUsageStaleness(account.usage, now, includeFableUsage, quotaPool).stale),
    confirmed:
      usable &&
      (probed.has(account.id) || usageConfirmed(account.usage, now, includeFableUsage, quotaPool)),
    hasSession: sessions.length > 0,
    hasLongWindow: longs.length > 0,
    noSessionLimit: hasNoSessionLimit(account.usage),
    sessionLeft,
    longLeft,
    weeklyLabel:
      includeFableUsage &&
      longs.some((window) => window.left === longLeft && isFableWeeklyWindow(window))
        ? "Fable weekly"
        : "weekly",
    sessionResetAt,
    longResetAt: Math.min(...longs.map((window) => window.reset ?? Infinity)),
    deadline: Math.min(
      ...longs
        .filter((window) => window.left > thresholds.weeklyThresholdPercent)
        .map((window) => window.reset ?? Infinity),
    ),
    usableAgainAt:
      blockers.length === 0
        ? Infinity
        : Math.max(...blockers.map((window) => window.reset ?? Infinity)),
  };
}

type Summary = ReturnType<typeof summarize>;

function sessionDescription(summary: Summary) {
  return summary.hasSession
    ? `${summary.sessionLeft}% 5-hour`
    : summary.noSessionLimit
      ? "no 5-hour limit"
      : "5-hour usage unreported";
}

/**
 * Recent enough to switch to without a confirmation probe: fresh under the inactive staleness
 * rule and measured within `AUTO_SWITCH_CONFIRM_MS`.
 */
export function usageConfirmed(
  usage: Pick<ServerProviderUsageLimits, "checkedAt" | "windows"> | undefined,
  now: number,
  includeFableUsage = false,
  antigravityQuotaPool?: AntigravityQuotaPool,
) {
  return (
    usage !== undefined &&
    !inactiveUsageStaleness(usage, now, includeFableUsage, antigravityQuotaPool).stale &&
    now - Date.parse(usage.checkedAt) <= AUTO_SWITCH_CONFIRM_MS
  );
}

/** Could take over from the active account, ignoring the user's exclusion. */
const isEligible = (account: AutoSwitchAccountView, activeId: ProviderAccountId) =>
  account.id !== activeId &&
  account.status === "ready" &&
  !account.loginInProgress &&
  account.duplicateOf === undefined;

/** The one candidate filter behind both auto-switch and `nextAccountId` ("Best option"). */
const isSwitchCandidate = (account: AutoSwitchAccountView, activeId: ProviderAccountId) =>
  isEligible(account, activeId) && account.autoSwitchExcluded !== true;

/** `4d 13h`, `5h 20m`, `12m`: how the activity log names a time left. */
function remainingText(ms: number) {
  if (!Number.isFinite(ms)) return "an unknown time";
  const minutes = Math.max(1, Math.ceil(ms / minute));
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  const rest = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
  return `${rest}m`;
}

/** The one weekly rule for every target, reactive and proactive. */
const hasWeeklyHeadroom = (candidate: Summary, rules: AutoSwitchRules) =>
  candidate.longLeft >=
  rules.weeklyThresholdPercent +
    (rules.endgame ? endgameTargetMarginPercent : weeklyTargetMarginPercent);

const hasClaudeSession = (summary: Summary) =>
  summary.account.driver === "claudeAgent" && summary.hasSession;

// Even one remaining point above the reserve makes a Claude session preferable to weekly-only usage.
const hasStrictHeadroom = (candidate: Summary, thresholds: AutoSwitchRules) =>
  (hasClaudeSession(candidate)
    ? candidate.sessionLeft > thresholds.thresholdPercent
    : candidate.sessionLeft >= thresholds.thresholdPercent + targetMarginPercent) &&
  hasWeeklyHeadroom(candidate, thresholds);

/** A 5-hour threshold switch accepts this much 5-hour quota when nothing clears the margin. */
const hasRelaxedHeadroom = (candidate: Summary, rules: AutoSwitchRules) =>
  candidate.sessionLeft >= rules.thresholdPercent + 1 && hasWeeklyHeadroom(candidate, rules);

/** At a hard 0%, anything with quota left beats stopping the chat. */
const hasLastResortHeadroom = (candidate: Summary) =>
  candidate.sessionLeft > 0 && candidate.longLeft > 0;

/**
 * `on` once no known account, the active one included, has weekly headroom by the normal target
 * rule but some account is still above the endgame floor; `done` once every account is at or
 * below it. A healthy active account keeps the normal rules, so it never hops to a nearly spent one.
 */
function endgameStage(
  thresholds: AutoSwitchThresholds,
  current: Summary | undefined,
  candidates: ReadonlyArray<Summary>,
): "off" | "on" | "done" {
  const known = candidates.filter((candidate) => candidate.known);
  const all = [...(current?.known ? [current] : []), ...known];
  if (
    thresholds.weeklyThresholdPercent <= endgameFloorPercent ||
    known.length === 0 ||
    all.some((summary) => hasWeeklyHeadroom(summary, thresholds))
  )
    return "off";
  return all.some((summary) => summary.longLeft > endgameFloorPercent) ? "on" : "done";
}

const endgameRules = (thresholds: AutoSwitchThresholds): AutoSwitchRules => ({
  ...thresholds,
  weeklyThresholdPercent: endgameFloorPercent,
  endgame: true,
});

const preferredOverActive = (candidate: Summary, current: Summary) =>
  hasClaudeSession(candidate) !== hasClaudeSession(current)
    ? hasClaudeSession(candidate)
    : candidate.deadline + hour < current.deadline;

/** Whether the active account is at a threshold (or unusable), so a reactive switch is due. */
const needFor = (
  current: Summary,
  thresholds: AutoSwitchRules,
): "signedOut" | "session" | "weekly" | undefined =>
  current.account.status === "signedOut" || current.account.status === "error"
    ? "signedOut"
    : current.sessionLeft <= thresholds.thresholdPercent
      ? "session"
      : current.longLeft <= thresholds.weeklyThresholdPercent
        ? "weekly"
        : undefined;

/** Earliest weekly deadline (hour buckets) first, then more weekly, then more 5-hour left. */
const compareCandidates = (a: Summary, b: Summary) => {
  const bucketA = Math.floor(a.deadline / hour);
  const bucketB = Math.floor(b.deadline / hour);
  return (
    Number(hasClaudeSession(b)) - Number(hasClaudeSession(a)) ||
    (bucketA === bucketB ? 0 : bucketA < bucketB ? -1 : 1) ||
    b.longLeft - a.longLeft ||
    b.sessionLeft - a.sessionLeft ||
    (a.account.id < b.account.id ? -1 : a.account.id > b.account.id ? 1 : 0)
  );
};

export interface NextAutoSwitchInput {
  readonly now: number;
  readonly config: AutoSwitchThresholds;
  readonly activeAccountId: ProviderAccountId | undefined;
  readonly accounts: ReadonlyArray<AutoSwitchAccountView>;
}

// Share auto-switch ranking with "Best option"; freshness, dwell, and the breaker do not rank targets.
export function nextAutoSwitchTarget(
  input: NextAutoSwitchInput,
): { readonly accountId: ProviderAccountId; readonly due: boolean } | undefined {
  const { activeAccountId, now } = input;
  if (activeAccountId === undefined) return undefined;
  const candidateAccounts = input.accounts.filter((account) =>
    isSwitchCandidate(account, activeAccountId),
  );
  const active = input.accounts.find((account) => account.id === activeAccountId);
  const summaries = (rules: AutoSwitchRules) => ({
    current: active === undefined ? undefined : summarize(active, now, rules, new Set()),
    candidates: candidateAccounts.map((account) =>
      summarize(account, now, rules, new Set(), active?.usage),
    ),
  });
  const base = summaries(input.config);
  const endgame = endgameStage(input.config, base.current, base.candidates) === "on";
  const config = endgame ? endgameRules(input.config) : input.config;
  const { current, candidates } = endgame ? summaries(config) : base;
  const rankBy = (headroom: (candidate: Summary) => boolean) =>
    candidates
      .filter((candidate) => candidate.known && headroom(candidate))
      .sort(compareCandidates);
  let ranking = rankBy((candidate) => hasStrictHeadroom(candidate, config));
  // Like a threshold switch: the endgame settles for a low 5-hour limit, a hard 0% for anything.
  if (ranking.length === 0 && endgame)
    ranking = rankBy((candidate) => hasRelaxedHeadroom(candidate, config));
  if (
    ranking.length === 0 &&
    current !== undefined &&
    (needFor(current, config) === "signedOut" || current.sessionLeft <= 0 || current.longLeft <= 0)
  )
    ranking = rankBy(hasLastResortHeadroom);
  if (current !== undefined && (needFor(current, config) !== undefined || !current.known)) {
    const first = ranking[0];
    return first && { accountId: first.account.id, due: needFor(current, config) !== undefined };
  }
  const sooner =
    current === undefined
      ? undefined
      : ranking.find((candidate) => preferredOverActive(candidate, current));
  const next = sooner ?? ranking[0];
  return next && { accountId: next.account.id, due: sooner !== undefined };
}

export function nextAutoSwitchAccountId(input: NextAutoSwitchInput) {
  return nextAutoSwitchTarget(input)?.accountId;
}

/** All time comes from the caller; a successful probe may confirm a rolled-over window. */
export function chooseNextAccount(input: AutoSwitchInput): AutoSwitchDecision {
  const { now, active, probed } = input;
  const threshold = input.config.thresholdPercent;
  const weeklyThreshold = input.config.weeklyThresholdPercent;
  const candidateAccounts = input.candidates.filter((account) =>
    isSwitchCandidate(account, active.id),
  );
  const summaries = (rules: AutoSwitchRules) => ({
    current: summarize(active, now, rules, probed),
    candidates: candidateAccounts.map((account) =>
      summarize(account, now, rules, probed, active.usage),
    ),
  });
  const base = summaries(input.config);
  const stage = endgameStage(input.config, base.current, base.candidates);
  const endgame = stage === "on";
  const config = endgame ? { ...input.config, ...endgameRules(input.config) } : input.config;
  const { current, candidates } = endgame ? summaries(config) : base;
  const endgameFlag = endgame && input.config.enabled ? { endgame: true as const } : {};
  const needsEndgameCheck = stage !== "off" && needFor(base.current, input.config) !== undefined;
  const unchecked = needsEndgameCheck
    ? base.candidates.filter((candidate) => !candidate.known || !candidate.fresh)
    : [];
  const retryAt = Math.min(
    ...unchecked.flatMap((candidate) => {
      const at = input.probeWakeAt?.get(candidate.account.id);
      return at !== undefined && at > now ? [at] : [];
    }),
  );
  const stay = (
    code: Extract<AutoSwitchDecision, { kind: "stay" }>["code"],
    reason: string,
    wakeAt = Infinity,
  ): AutoSwitchDecision => ({
    kind: "stay",
    code,
    reason,
    ...(Number.isFinite(Math.min(wakeAt, retryAt)) ? { wakeAt: Math.min(wakeAt, retryAt) } : {}),
    ...endgameFlag,
  });
  const duration = (at: number) =>
    !Number.isFinite(at)
      ? "an unknown time"
      : at - now >= 24 * hour
        ? `${Math.ceil((at - now) / (24 * hour))}d`
        : at - now >= hour
          ? `${Math.ceil((at - now) / hour)}h`
          : `${Math.max(0, Math.ceil((at - now) / minute))}m`;
  const probe = (accounts: ReadonlyArray<Summary>): AutoSwitchDecision => ({
    kind: "probe",
    accountIds: accounts.map(({ account }) => account.id),
    reason: `Checking ${accounts.map(({ account }) => account.label).join(" and ")} before switching from ${active.label}; usage must be confirmed within ${AUTO_SWITCH_CONFIRM_MS / minute} minutes.`,
  });
  const compare = compareCandidates;
  // The gate can't probe it now. A fresh account stays usable on its stored numbers.
  const blocked = (candidate: Summary) =>
    input.probeBlocked?.has(candidate.account.id) === true && !candidate.fresh;
  const hasHeadroom = (candidate: Summary, strict: boolean) =>
    strict
      ? hasStrictHeadroom(candidate, config)
      : hasRelaxedHeadroom(candidate, config) &&
        // Relaxed session headroom only matters when the session is what ran low.
        (hard ||
          need !== "session" ||
          !current.hasSession ||
          candidate.sessionLeft >= current.sessionLeft + targetMarginPercent);
  const rankBy = (headroom: (candidate: Summary) => boolean) =>
    candidates
      .filter((candidate) => !blocked(candidate) && candidate.known && headroom(candidate))
      .sort(compare);
  const rank = (strict: boolean) => rankBy((candidate) => hasHeadroom(candidate, strict));
  const pickOrProbe = (
    ranking: ReadonlyArray<Summary>,
  ): Summary | AutoSwitchDecision | undefined => {
    const freshIndex = ranking.findIndex((candidate) => candidate.fresh);
    const prefix = freshIndex === -1 ? ranking : ranking.slice(0, freshIndex);
    const stale = prefix
      .filter((candidate) => !probed.has(candidate.account.id))
      .slice(0, maxProbe);
    if (stale.length > 0) return probe(stale);
    if (freshIndex === -1) return undefined;
    const target = ranking[freshIndex]!;
    // Only the chosen target is confirmed, and only when the gate would let the probe run.
    return target.confirmed || input.probeBlocked?.has(target.account.id) === true
      ? target
      : probe([target]);
  };
  if (!config.enabled) return stay("healthy", `Auto-switch is off for ${active.label}.`);
  const signedOut = active.status === "signedOut" || active.status === "error";
  if (!signedOut && !current.known)
    return stay(
      "healthy",
      `Waiting for usage from ${active.label} before switching at ${threshold}% 5-hour or ${weeklyThreshold}% weekly left.`,
    );
  // Only lower the weekly threshold after checking candidates whose quota might have recovered.
  const checkable = unchecked
    .filter(
      (candidate) =>
        !probed.has(candidate.account.id) && !input.probeBlocked?.has(candidate.account.id),
    )
    .sort(compare)
    .slice(0, maxProbe);
  if (checkable.length > 0) return probe(checkable);
  const hard = signedOut || current.sessionLeft <= 0 || current.longLeft <= 0;
  const need = needFor(current, config);
  const targetResets = (target: Summary) =>
    Number.isFinite(target.deadline)
      ? `${target.account.label} resets in ${remainingText(target.deadline - now)}`
      : target.hasLongWindow
        ? `${target.account.label} has ${target.longLeft}% weekly left`
        : `${target.account.label} has ${sessionDescription(target)}`;
  const switchSummaries = {
    session: (target: Summary) =>
      `5-hour limit at ${current.sessionLeft}% · ${target.account.label} has ${target.hasSession ? `${target.sessionLeft}% left` : sessionDescription(target)}`,
    weekly: (target: Summary) =>
      `${current.weeklyLabel === "weekly" ? "Weekly" : current.weeklyLabel} limit at ${current.longLeft}% · ${targetResets(target)}`,
    signedOut: (target: Summary) =>
      `${active.label} is signed out or unavailable · ${targetResets(target)}`,
    expiring: (target: Summary) =>
      hasClaudeSession(target) && !current.hasSession
        ? `${target.account.label} has ${target.sessionLeft}% of its 5-hour quota left`
        : `${targetResets(target)}, sooner than ${active.label}, so its quota gets used first`,
  };
  const switchTo = (
    target: Summary,
    trigger: "session" | "weekly" | "signedOut" | "expiring",
  ): AutoSwitchDecision => ({
    kind: "switch",
    targetAccountId: target.account.id,
    trigger,
    summary: switchSummaries[trigger](target),
    ...endgameFlag,
    reason:
      endgame && trigger === "weekly"
        ? `${active.label} is at ${current.longLeft}% of its ${current.weeklyLabel} limit; switching to ${target.account.label} (${target.longLeft}% left, resets in ${remainingText(target.deadline - now)}).`
        : trigger === "expiring"
          ? hasClaudeSession(target) && !current.hasSession
            ? `Switching from ${active.label} to ${target.account.label} to use its available 5-hour quota (${target.sessionLeft}% left).`
            : `${target.account.label}'s weekly limit resets in ${duration(target.deadline)}, sooner than ${active.label}'s (${Number.isFinite(current.deadline) ? duration(current.deadline) : "no known reset"}). Using ${target.account.label} first so its quota doesn't expire unused.`
          : `${active.label} ${trigger === "signedOut" ? "is signed out or unavailable" : trigger === "session" ? `has ${current.sessionLeft}% of its 5-hour limit left` : `has ${current.longLeft}% of its ${current.weeklyLabel} limit left`}; switching to ${target.account.label} (${trigger === "weekly" ? "" : target.hasSession ? `5-hour ${target.sessionLeft}% left; ` : `${sessionDescription(target)}; `}weekly resets in ${duration(target.deadline)}, ${target.longLeft}% left).`,
  });
  // At or below the threshold, any healthy candidate wins; the target margin prevents flapping.
  if (need !== undefined) {
    for (const strict of [true, false]) {
      const selection = pickOrProbe(rank(strict));
      if (selection !== undefined)
        return "kind" in selection ? selection : switchTo(selection, need);
    }
    if (hard) {
      const selection = pickOrProbe(rankBy(hasLastResortHeadroom));
      if (selection !== undefined)
        return "kind" in selection ? selection : switchTo(selection, need);
    }
    const unknown = candidates
      .filter(
        (candidate) => !candidate.known && !probed.has(candidate.account.id) && !blocked(candidate),
      )
      .sort((a, b) => (a.account.id < b.account.id ? -1 : a.account.id > b.account.id ? 1 : 0))
      .slice(0, maxProbe);
    if (unknown.length > 0) return probe(unknown);
    if (
      candidates.length === 0 &&
      input.candidates.some(
        (account) => account.autoSwitchExcluded === true && isEligible(account, active.id),
      )
    )
      return stay("noCandidates", "No other account is available for auto-switch.");
    if (candidates.length === 0)
      return stay(
        "noCandidates",
        `No other ready accounts are available for ${active.label}; ${input.candidates.length} saved candidates checked.`,
      );
    if (stage === "done") {
      const resetsFirst = [current, ...candidates.filter((candidate) => candidate.known)]
        .filter((summary) => Number.isFinite(summary.longResetAt))
        .sort((a, b) => a.longResetAt - b.longResetAt || compare(a, b))[0];
      return stay(
        "allExhausted",
        `All ${input.providerLabel ? `${input.providerLabel} ` : ""}accounts are down to ${endgameFloorPercent}% of their weekly limit.${resetsFirst === undefined ? " Waiting for a weekly reset." : ` ${resetsFirst.account.label} resets first, in ${remainingText(resetsFirst.longResetAt - now)}.`}`,
        resetsFirst === undefined ? undefined : resetsFirst.longResetAt + resetGraceMs,
      );
    }
    const first = [current, ...candidates]
      .filter((candidate) => Number.isFinite(candidate.usableAgainAt))
      .sort((a, b) => a.usableAgainAt - b.usableAgainAt || compare(a, b))[0];
    const probeWakeAt = Math.min(
      ...candidates
        .filter(
          (candidate) =>
            blocked(candidate) &&
            (!candidate.known || hasHeadroom(candidate, true) || hasHeadroom(candidate, false)),
        )
        .map((candidate) => input.probeWakeAt?.get(candidate.account.id) ?? Infinity)
        .filter((at) => at > now),
    );
    return stay(
      "allExhausted",
      `No account has enough confirmed quota above the ${threshold}% 5-hour and ${weeklyThreshold}% weekly thresholds to replace ${active.label}.${first === undefined ? " Waiting for usable account usage." : ` ${first.account.label} frees up first (blocking limits reset in ${duration(first.usableAgainAt)}).`}`,
      Math.min(first?.usableAgainAt ?? Infinity, probeWakeAt),
    );
  }
  // Proactive rebalancing alone is rate-limited, so early switches cannot ping-pong.
  const recent = input.recentAutoSwitchAts.filter((at) => at > now - hour && at <= now);
  if (recent.length >= 4)
    return stay(
      "circuitBreaker",
      `Keeping ${active.label}: ${recent.length} automatic switches in the last hour; pausing early rotation.`,
      Math.min(...recent) + hour,
    );
  // Use up quota that resets sooner first, down to the weekly threshold. A fresh reset moves an
  // account's deadline a week out, so it stops being preferred on its own; deadlines only ever
  // move earlier along a chain of proactive switches, so they cannot ping-pong.
  const preferred = (candidate: Summary) => preferredOverActive(candidate, current);
  const proactive = rank(true).filter(preferred);
  const lastSwitchAt = Math.max(
    input.lastSwitchAt ?? -Infinity,
    input.lastManualSwitchAt ?? -Infinity,
  );
  if (now - lastSwitchAt < proactiveDwellMs) {
    const dwellEnd = lastSwitchAt + proactiveDwellMs;
    const pending = proactive[0];
    return stay(
      "dwell",
      pending === undefined
        ? `Keeping ${active.label} for at least ${proactiveDwellMs / minute} minutes after the last switch.`
        : hasClaudeSession(pending) && !current.hasSession
          ? `Switching from ${active.label} to ${pending.account.label} in ${remainingText(dwellEnd - now)} to use its 5-hour quota.`
          : `Switching from ${active.label} to ${pending.account.label} in ${remainingText(dwellEnd - now)}: its weekly limit resets sooner (${remainingText(pending.deadline - now)}).`,
      dwellEnd,
    );
  }
  const selection = pickOrProbe(proactive);
  if (selection !== undefined)
    return "kind" in selection ? selection : switchTo(selection, "expiring");
  const preferredCandidates = candidates.filter(
    (candidate) => candidate.known && preferred(candidate),
  );
  // A sooner-resetting account whose session is low becomes a target once its session resets.
  const sessionLow = preferredCandidates
    .filter(
      (candidate) => hasWeeklyHeadroom(candidate, config) && !hasStrictHeadroom(candidate, config),
    )
    .sort((a, b) => a.sessionResetAt - b.sessionResetAt || compare(a, b));
  const sessionWakeAt = Math.min(
    ...sessionLow.map((candidate) => candidate.sessionResetAt).filter((at) => at > now),
  );
  const weeklyLow = preferredCandidates
    .filter((candidate) => !hasWeeklyHeadroom(candidate, config))
    .sort((a, b) => a.deadline - b.deadline || compare(a, b));
  // A weekly reset moves a deadline, which can make proactive rebalancing worthwhile.
  const weeklyWakeAt = Math.min(
    ...[current, ...candidates.filter((candidate) => candidate.known && !blocked(candidate))]
      .map((summary) => summary.longResetAt + resetGraceMs)
      .filter((at) => at > now),
  );
  const waiting = sessionLow[0];
  const skipped = weeklyLow[0];
  return stay(
    "healthy",
    waiting !== undefined
      ? `Keeping ${active.label}. ${waiting.account.label}'s 5-hour limit is low${waiting.sessionResetAt > now && Number.isFinite(waiting.sessionResetAt) ? `; switching when it resets in ${remainingText(waiting.sessionResetAt - now)}` : ""}.`
      : endgame
        ? `Endgame: using ${active.label} down to ${endgameFloorPercent}% before switching (all accounts are low).`
        : skipped !== undefined
          ? `Keeping ${active.label}. ${skipped.account.label} resets sooner but only has ${skipped.longLeft}% weekly left.`
          : `${active.label} has ${sessionDescription(current)} and ${current.hasLongWindow ? `${current.longLeft}% weekly quota left` : "no reported weekly quota"}; no switch needed.`,
    Math.min(
      sessionWakeAt,
      weeklyWakeAt,
      ...candidates
        .filter(
          (candidate) =>
            blocked(candidate) &&
            hasClaudeSession(candidate) &&
            !current.hasSession &&
            hasStrictHeadroom(candidate, config),
        )
        .map((candidate) => input.probeWakeAt?.get(candidate.account.id) ?? Infinity)
        .filter((at) => at > now),
    ),
  );
}
