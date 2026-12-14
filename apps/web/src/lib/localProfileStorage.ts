import { isElectron } from "../env";

// A hint only picks storage keys. The live server session must confirm a private
// profile before the root mounts the workspace.
const PROFILE_HOSTS = "2code:profile-hosts:v1";
const PROFILE_HINTS = "2code:profile-hints:v1";
type ProfileHints = ReadonlyMap<string, string | null>;

function readProfileHints(): ProfileHints {
  try {
    const raw: unknown = JSON.parse(window.sessionStorage.getItem(PROFILE_HINTS) ?? "{}");
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return new Map();
    const hints = new Map<string, string | null>();
    for (const [id, value] of Object.entries(raw)) {
      if (value === null || typeof value === "string") hints.set(id, value);
    }
    // A fresh tab has no confirmed session. Until the handshake, keep the old
    // unscoped cache and original drafts hidden on hosts that enabled profiles.
    const hosts: unknown = JSON.parse(window.localStorage.getItem(PROFILE_HOSTS) ?? "[]");
    if (Array.isArray(hosts)) {
      for (const host of hosts)
        if (typeof host === "string" && !hints.has(host)) hints.set(host, null);
    }
    return hints;
  } catch {
    return new Map();
  }
}

export const profileHints = readProfileHints();

function profileStoragePrefix(hints: ProfileHints): string {
  const active = [...hints]
    .filter(([, id]) => id !== "legacy")
    .sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1));
  return active.length ? `2code:profiles:${JSON.stringify(active)}:` : "";
}

// Freeze the namespace for this document. Writes flushed by beforeunload still
// belong to the outgoing profile, including when another tab started the switch.
const prefix = profileStoragePrefix(profileHints);
export const profileStorageKey = (key: string) => prefix + key;

export function switchProfileStorage(hints: ProfileHints): boolean {
  try {
    window.sessionStorage.setItem(PROFILE_HINTS, JSON.stringify(Object.fromEntries(hints)));
    window.localStorage.setItem(PROFILE_HOSTS, JSON.stringify([...hints.keys()]));
    window.history.replaceState(null, "", isElectron ? "#/" : "/");
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}
