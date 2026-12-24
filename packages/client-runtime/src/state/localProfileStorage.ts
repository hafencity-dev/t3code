import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";

type Selection = ReadonlyMap<string, string | null>;
type ProfileHintStore = {
  read: () => string | undefined | null;
  write: (raw: string) => void;
  uuid: () => string;
};

function decode(store: ProfileHintStore) {
  const hints = new Map<string, string | null>();
  const namespaces = new Map<string, string>();
  try {
    const raw: unknown = JSON.parse(store.read() ?? "{}");
    if (typeof raw === "object" && raw !== null) {
      if ("hints" in raw && raw.hints && typeof raw.hints === "object") {
        for (const [id, value] of Object.entries(raw.hints)) {
          if (value === null || typeof value === "string") hints.set(id, value);
        }
      }
      if ("namespaces" in raw && raw.namespaces && typeof raw.namespaces === "object") {
        for (const [key, name] of Object.entries(raw.namespaces)) {
          if (typeof name === "string" && /^[a-z0-9-]+$/i.test(name)) namespaces.set(key, name);
        }
      }
    }
  } catch {
    // An unavailable native store cannot supply a previous profile.
  }
  return { hints, namespaces };
}

// One file can contain drafts for many hosts. Use a short opaque name per
// selection so adding another host never exceeds native file name limits.
function selectionKey(selection: Selection) {
  const entries = [...selection].filter(([, id]) => id !== "legacy");
  entries.sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1));
  return entries.length ? JSON.stringify(entries) : "";
}

export function createLocalProfileStorage(store: ProfileHintStore) {
  const { hints, namespaces } = decode(store);
  const namespace = namespaces.get(selectionKey(hints));

  function save(next: Selection) {
    const key = selectionKey(next);
    if (key && !namespaces.has(key)) namespaces.set(key, store.uuid());
    store.write(
      JSON.stringify({
        hints: Object.fromEntries(next),
        namespaces: Object.fromEntries(namespaces),
      }),
    );
  }
  return {
    key: (name: string) => (namespace ? `${namespace}.${name}` : name),
    profiled: (id: string) => hints.has(id),
    select: (id: EnvironmentId, active: string | null) => save(new Map(hints).set(id, active)),
    reconcile(configs: ReadonlyMap<string, ServerConfig["localProfiles"]>) {
      const updated = new Map(hints);
      for (const [id, profile] of configs) {
        if (profile?.enabled) updated.set(id, profile.activeId);
        else updated.delete(id);
      }
      const missing = [...hints].filter(
        ([id, value]) => value !== null && value !== "legacy" && !configs.has(id),
      );
      return {
        changed:
          updated.size !== hints.size ||
          [...updated].some(([id, value]) => value !== hints.get(id)),
        pending: missing.length > 0,
        save: () => {
          for (const [id] of missing) updated.set(id, null);
          save(updated);
        },
      };
    },
  };
}
