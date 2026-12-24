import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import * as Atom from "effect/reactivity/Atom";
import { T } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";
import { shallow } from "zustand/shallow";
import { environmentCatalog } from "../../connection/catalog";
import { profileHints, switchProfileStorage } from "../../lib/localProfileStorage";
import { environmentSession, sessionHasScope } from "../../state/session";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

// Read the handshake, never a cached or broadcast config from another session.
export const profileDevicesAtom = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries].flatMap(([id, entry]) => {
    if (!entry.enabled) return [];
    const config = get(environmentSession.initialConfigValueAtom(id));
    if (!config) return [];
    const session = get(environmentSession.sessionStateAtom(id));
    return [
      {
        id,
        label: entry.target.label,
        profile: config.localProfiles,
        canRead: sessionHasScope(session, AuthOrchestrationReadScope),
        canCreate: sessionHasScope(session, AuthOrchestrationOperateScope),
      },
    ];
  }),
).pipe(Atom.withLabel("local-profiles:devices"));

const confirmedProfiles = Atom.make((get) => {
  const hints = new Map(profileHints);
  for (const { id, profile } of get(profileDevicesAtom)) {
    if (profile?.enabled) hints.set(id, profile.activeId);
    else hints.delete(id);
  }
  return hints;
}).pipe(Atom.withEquality(shallow), Atom.withLabel("local-profiles:confirmed"));

export function LocalProfileGuard({ children }: { children: ReactNode }) {
  const confirmed = useAtomValue(confirmedProfiles);
  const devices = useAtomValue(profileDevicesAtom);
  const [unavailable, setUnavailable] = useState(false);
  const [verified, setVerified] = useState(false);
  const missing = [...profileHints].filter(
    ([id, active]) =>
      active !== null && active !== "legacy" && !devices.some((device) => device.id === id),
  );
  const changed = !shallow(confirmed, profileHints);
  if (!verified && !changed && !missing.length) setVerified(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A replacement transport can name a different server-side profile. Remount all stores under its namespace.
  useEffect(() => {
    if (changed && !switchProfileStorage(confirmed)) queueMicrotask(() => setUnavailable(true));
  }, [changed, confirmed]);
  if (verified && !changed) return children;
  return (
    <main className="flex h-dvh flex-col items-center justify-center gap-3 p-6 text-sm">
      {unavailable ? (
        <p role="alert">
          <T>Allow session storage and reload to use profiles.</T>
        </p>
      ) : (
        <>
          <Spinner />
          <p role="status">
            <T>Checking your profile with the host…</T>
          </p>
          {!changed && missing.length > 0 ? (
            <Button
              variant="outline"
              onClick={() => {
                const next = new Map(confirmed);
                for (const [id] of missing) next.set(id, null);
                if (!switchProfileStorage(next)) setUnavailable(true);
              }}
            >
              <T>Continue without offline profiles</T>
            </Button>
          ) : null}
        </>
      )}
    </main>
  );
}
