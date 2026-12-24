// fork: provider accounts
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";

// After a hot switch, failed probes may retain old windows and existing streams
// can publish anonymous usage for the previous token. Trust fresh, identity-verified
// probes only, rejecting windows that still match the old account's reset times.
export interface UsageWindowFingerprint {
  readonly id: string;
  readonly resetsAt: number;
}

/** Probe times round differently than rate-limit events (13:59:59.904 vs 14:00:00). */
const SAME_RESET_TOLERANCE_MS = 60_000;

export function usageFingerprint(
  usage: ServerProviderUsageLimits | undefined,
): ReadonlyArray<UsageWindowFingerprint> {
  return (usage?.windows ?? []).flatMap((window) => {
    const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    return Number.isFinite(resetsAt) ? [{ id: window.id, resetsAt }] : [];
  });
}

const matches = (list: ReadonlyArray<UsageWindowFingerprint>, window: UsageWindowFingerprint) =>
  list.some(
    (known) =>
      known.id === window.id &&
      Math.abs(known.resetsAt - window.resetsAt) < SAME_RESET_TOLERANCE_MS,
  );

/** A window resets when the previous account's does, and not when this account's does. */
export function carriesPreviousAccountWindows(
  usage: ServerProviderUsageLimits | undefined,
  previous: ReadonlyArray<UsageWindowFingerprint>,
  own: ReadonlyArray<UsageWindowFingerprint>,
) {
  return usageFingerprint(usage).some(
    (window) => matches(previous, window) && !matches(own, window),
  );
}

/**
 * A snapshot whose windows this very probe measured, for this identity. A probe that failed its
 * usage request keeps the older windows (and their older `checkedAt`); a runtime event stamps
 * its own time. Explicit probe provenance survives the capabilities cache; snapshot timestamps
 * are independent of when usage was measured.
 */
export function isVerifiedProbe(
  snapshot: ServerProvider,
  email: string | undefined,
  workspaceId?: string,
) {
  const usage = snapshot.usageLimits;
  const measured = usage?.probeCheckedAt !== undefined && usage.probeCheckedAt === usage.checkedAt;
  const noQuota = measured && usage?.unavailable?.reason === "unsupported";
  return (
    snapshot.auth.status === "authenticated" &&
    (email === undefined || snapshot.auth.email?.toLowerCase() === email.toLowerCase()) &&
    (workspaceId === undefined ||
      snapshot.auth.workspaceId === undefined ||
      workspaceId === snapshot.auth.workspaceId) &&
    usage !== undefined &&
    (noQuota ||
      (usage.unavailable === undefined &&
        usage.windows.length > 0 &&
        (measured ||
          (usage.probeCheckedAt === undefined && usage.checkedAt === snapshot.checkedAt))))
  );
}

interface HotSwitchRecord {
  readonly toAccountId: string;
  readonly toEmail: string | undefined;
  readonly toWorkspaceId?: string | undefined;
  /** Windows the accounts switched away from were last known to have. */
  readonly previous: ReadonlyArray<UsageWindowFingerprint>;
  /** The new account's own windows: stored, then from each verified probe. */
  own: ReadonlyArray<UsageWindowFingerprint>;
  verified: boolean;
  /** The last live usage accepted for the new account. */
  accepted: ServerProviderUsageLimits | undefined;
}

export type HotSwitchUsageVerdict =
  | { readonly live: true }
  | {
      readonly live: false;
      /** Verified usage to show instead of the live snapshot; else the stored numbers. */
      readonly usage: ServerProviderUsageLimits | undefined;
      readonly reason: "unverified" | "previousAccount";
    };

export function makeClaudeHotSwitchUsageGuard() {
  let record: HotSwitchRecord | undefined;
  /** Every published snapshot: a verified probe verifies the account and renews its windows. */
  const observe = (snapshot: ServerProvider | undefined) => {
    if (!record || !snapshot || !isVerifiedProbe(snapshot, record.toEmail, record.toWorkspaceId))
      return;
    record.verified = true;
    record.own = usageFingerprint(snapshot.usageLimits);
  };
  return {
    /**
     * Credentials moved to `toAccountId`. `previous` holds the outgoing account's verified live
     * and stored usage; windows of earlier switches stay while they have not reset, since their
     * streams may still be running.
     */
    switched(input: {
      readonly toAccountId: string;
      readonly toEmail: string | undefined;
      readonly toWorkspaceId?: string | undefined;
      readonly toStored: ServerProviderUsageLimits | undefined;
      readonly previous: ReadonlyArray<ServerProviderUsageLimits | undefined>;
      readonly now: number;
    }) {
      const carried = (record?.previous ?? []).filter((window) => window.resetsAt > input.now);
      record = {
        toAccountId: input.toAccountId,
        toEmail: input.toEmail,
        toWorkspaceId: input.toWorkspaceId,
        previous: [...carried, ...input.previous.flatMap(usageFingerprint)],
        own: usageFingerprint(input.toStored),
        verified: false,
        accepted: undefined,
      };
    },
    observe,
    /** Whether the active account may use the live snapshot's usage. */
    resolve(activeAccountId: string, snapshot: ServerProvider | undefined): HotSwitchUsageVerdict {
      if (!record || record.toAccountId !== activeAccountId) return { live: true };
      observe(snapshot);
      // Another identity's snapshot is never this account's; ownership checks drop it anyway.
      const foreign =
        (record.toEmail !== undefined &&
          snapshot?.auth.email !== undefined &&
          snapshot.auth.email.toLowerCase() !== record.toEmail.toLowerCase()) ||
        (record.toWorkspaceId !== undefined &&
          snapshot?.auth.workspaceId !== undefined &&
          snapshot.auth.workspaceId !== record.toWorkspaceId);
      if (!record.verified || !snapshot?.usageLimits || foreign)
        return { live: false, usage: record.accepted, reason: "unverified" };
      if (carriesPreviousAccountWindows(snapshot.usageLimits, record.previous, record.own))
        return { live: false, usage: record.accepted, reason: "previousAccount" };
      record.accepted = snapshot.usageLimits;
      return { live: true };
    },
  };
}
