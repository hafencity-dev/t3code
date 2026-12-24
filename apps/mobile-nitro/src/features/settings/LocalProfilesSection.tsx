import { useAtomValue } from "@effect/atom-react";
import { createLocalProfilesEnvironmentAtoms } from "@t3tools/client-runtime/state/local-profiles";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Redacted from "effect/Redacted";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { View } from "nitro-ui-renderer";
import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { useMessages } from "../../i18n/messages.ts";
import { localProfiles } from "../../platform/localProfiles.ts";
import { environmentCatalog } from "../../state/environmentCatalog.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { promptSecret } from "../../ui/uikit.ts";
import { ActionRow, Note } from "./controls.tsx";

const profiles = createLocalProfilesEnvironmentAtoms(connectionAtomRuntime);
const restarting = Atom.make(false).pipe(Atom.keepAlive);
const reconcile = Atom.make((get) =>
  localProfiles.reconcile(
    new Map(
      [...get(environmentCatalog.catalogValueAtom).entries].flatMap(([id, entry]) => {
        const config = entry.enabled ? get(environmentSession.initialConfigValueAtom(id)) : null;
        return config ? [[id, config.localProfiles] as const] : [];
      }),
    ),
  ),
);

// Nitro has no in-process reload. Unmount every screen including the old navigation stack.
function requireRestart(save: () => void) {
  if (appAtomRegistry.get(restarting)) return;
  appAtomRegistry.set(restarting, true);
  try {
    save();
  } catch {
    /* The next handshake will still require a matching selection. */
  }
}

export function ProfileGuard({ children }: { children: ReactNode }) {
  const m = useMessages();
  const theme = useTheme();
  const next = useAtomValue(reconcile);
  const switching = useAtomValue(restarting);
  const [verified, setVerified] = useState(false);
  if (!verified && !next.pending && !next.changed) setVerified(true);
  useEffect(() => {
    if (next.changed) requireRestart(next.save);
  }, [next]);
  if (switching || next.changed || (!verified && next.pending)) {
    return (
      <View
        style={{ background: theme.screen }}
        layout={{ flex: 1, justifyContent: "center", paddingHorizontal: 24, gap: 16 }}
      >
        <Note>
          {switching || next.changed
            ? m(msg("Close and reopen the app to finish switching profiles."))
            : m(msg("Checking your profile with the host…"))}
        </Note>
        {!switching && !next.changed ? (
          <ActionRow
            icon="lock"
            title={m(msg("Continue without offline profiles"))}
            onPress={() => requireRestart(next.save)}
          />
        ) : null}
      </View>
    );
  }
  return children;
}

export function LocalProfilesSection({ environmentId }: { environmentId: EnvironmentId }) {
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  if (!allowed) return null;
  return <ProfileList key={environmentId} environmentId={environmentId} />;
}

function ProfileList({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const query = useAtomValue(profiles.list({ environmentId, input: {} }));
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  async function submit(id: string | null, name: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const secret =
        id === null || id === "legacy"
          ? ""
          : await promptSecret({
              title: name,
              placeholder: m(msg("Profile password")),
              confirmText: m(msg("Unlock")),
            });
      if (secret === undefined) return;
      const options = { reportFailure: false, reportDefect: false };
      const result = await (id === null
        ? runAtomCommand(appAtomRegistry, profiles.lock, { environmentId, input: {} }, options)
        : runAtomCommand(
            appAtomRegistry,
            profiles.unlock,
            { environmentId, input: { id, password: Redacted.make(secret) } },
            options,
          ));
      if (result._tag === "Success") {
        requireRestart(() => localProfiles.select(environmentId, result.value.activeId));
        return;
      }
      const cause = squashAtomCommandFailure(result);
      setFailure(cause instanceof Error ? cause.message : m(msg("Couldn't update the profile.")));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  if (query._tag !== "Success")
    return query._tag === "Failure" ? (
      <Note tone="danger">{m(msg("Couldn't load profiles."))}</Note>
    ) : null;
  const data = query.value;
  return (
    <GroupedSection title={m(msg("Chat profiles"))}>
      {[...data.profiles, { id: "legacy", name: m(msg("Original chats")) }].map(({ id, name }) => (
        <ActionRow
          key={id}
          icon={data.activeId === id ? "lock" : "person"}
          disabled={busy}
          title={
            data.activeId === id
              ? m(msg`Lock ${{ name }}`)
              : id === "legacy"
                ? name
                : m(msg`Unlock ${{ name }}`)
          }
          onPress={() => void submit(data.activeId === id ? null : id, name)}
        />
      ))}
      <Note>{m(msg("Switching profiles requires reopening the app."))}</Note>
      {failure ? <Note tone="danger">{failure}</Note> : null}
    </GroupedSection>
  );
}
