import { useAtomValue } from "@effect/atom-react";
import { createLocalProfilesEnvironmentAtoms } from "@t3tools/client-runtime/state/local-profiles";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Redacted from "effect/Redacted";
import * as Atom from "effect/reactivity/Atom";
import { reloadAppAsync } from "expo";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { localProfiles } from "../../persistence/local-profiles";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSession } from "../../state/session";
import { flushThreadOutbox } from "../../state/thread-outbox";
import { flushComposerDrafts } from "../../state/use-composer-drafts";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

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

async function restart(save: () => void) {
  if (appAtomRegistry.get(restarting)) return;
  appAtomRegistry.set(restarting, true);
  await settlePromise(async () => {
    save();
    await Promise.all([flushComposerDrafts(), flushThreadOutbox()]);
    await reloadAppAsync();
  });
}

export function ProfileGuard({ children }: { children: ReactNode }) {
  const gt = useGT();
  const next = useAtomValue(reconcile);
  const switching = useAtomValue(restarting);
  const [verified, setVerified] = useState(false);
  if (!verified && !next.pending && !next.changed) setVerified(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restart on a server-side session change before mounting any private draft.
  useEffect(() => {
    if (next.changed) void restart(next.save);
  }, [next]);
  if (switching || next.changed || (!verified && next.pending)) {
    return (
      <View className="flex-1 items-center justify-center gap-4 bg-screen px-6">
        <AppText className="text-center text-base text-foreground">
          {switching || next.changed
            ? gt`Switching profiles. Reopen the app if it doesn't restart.`
            : gt`Checking your profile with the host…`}
        </AppText>
        {!switching && !next.changed ? (
          <ListActionRow
            label={gt`Continue without offline profiles`}
            onPress={() => void restart(next.save)}
          />
        ) : null}
      </View>
    );
  }
  return children;
}

export function LocalProfilesSection({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const { data, error, refresh } = useEnvironmentQuery(profiles.list({ environmentId, input: {} }));
  const [selected, setSelected] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const options = { reportFailure: false, reportDefect: false };
  const unlock = useAtomCommand(profiles.unlock, options);
  const lock = useAtomCommand(profiles.lock, options);
  async function submit(id: string | null, secret: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setPassword("");
    setFailure(null);
    const result = await (id === null
      ? lock({ environmentId, input: {} })
      : unlock({ environmentId, input: { id, password: Redacted.make(secret) } }));
    if (result._tag === "Success") {
      await restart(() => localProfiles.select(environmentId, result.value.activeId));
      return;
    }
    const cause = squashAtomCommandFailure(result);
    setFailure(cause instanceof Error ? cause.message : gt`Couldn't update the profile.`);
    pending.current = false;
    setBusy(false);
  }
  return (
    <SettingsSection
      title={gt`Chat profiles`}
      footer={gt`Switching or locking restarts this app. Running chats continue on the host.`}
    >
      {error ? <ListActionRow label={gt`Retry`} description={error} onPress={refresh} /> : null}
      {data
        ? [...data.profiles, { id: "legacy", name: gt`Original chats` }].map(({ id, name }) => (
            <ListActionRow
              key={id}
              label={name}
              disabled={busy}
              detail={data.activeId === id ? gt`Lock` : id === "legacy" ? gt`Open` : gt`Unlock`}
              onPress={() => {
                if (data.activeId === id) return void submit(null, "");
                if (id === "legacy") return void submit(id, "");
                setSelected(id);
                setFailure(null);
                setPassword("");
              }}
            />
          ))
        : null}
      {selected && data ? (
        <>
          <View className="px-4 py-2">
            <SecretTextInput
              key={selected}
              accessibilityLabel={gt`Profile password`}
              placeholder={gt`Profile password`}
              value={password}
              onChangeText={setPassword}
              editable={!busy}
              onSubmitEditing={(value) => void submit(selected, value)}
            />
          </View>
          <ListActionRow
            label={gt`Unlock ${{ name: data.profiles.find((profile) => profile.id === selected)?.name ?? "" }}`}
            disabled={busy || !password}
            onPress={() => void submit(selected, password)}
          />
        </>
      ) : null}
      {failure ? (
        <AppText className="px-4 py-2 text-sm text-danger-foreground">{failure}</AppText>
      ) : null}
    </SettingsSection>
  );
}
