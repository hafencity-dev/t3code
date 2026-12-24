import { useAtomValue } from "@effect/atom-react";
import { createLocalProfilesEnvironmentAtoms } from "@t3tools/client-runtime/state/local-profiles";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LocalProfile, LocalProfilesSnapshot } from "@t3tools/contracts/localProfiles";
import * as Redacted from "effect/Redacted";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  KeyRoundIcon,
  LinkIcon,
  LockIcon,
  MonitorIcon,
  PlusIcon,
  UserRoundIcon,
} from "lucide-react";
import { useState } from "react";
import { connectionAtomRuntime } from "../../connection/runtime";
import { profileHints, switchProfileStorage } from "../../lib/localProfileStorage";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { profileDevicesAtom } from "./LocalProfileGuard";

const profiles = createLocalProfilesEnvironmentAtoms(connectionAtomRuntime);

export function LocalProfileSwitcher() {
  const gt = useGT();
  const devices = useAtomValue(profileDevicesAtom).filter(
    (device) => device.profile && device.canRead,
  );
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const device =
    devices.find((item) => item.id === selected) ??
    devices.find((item) => item.profile?.enabled) ??
    devices[0];
  const query = useEnvironmentQuery(
    device && (open || device.profile?.enabled)
      ? profiles.list({ environmentId: device.id, input: {} })
      : null,
  );
  if (!device) return null;
  const snapshot = query.data;
  const active = snapshot?.profiles.find((item) => item.id === snapshot.activeId);
  const enabled = snapshot?.enabled ?? device.profile?.enabled;
  const activeId = snapshot ? snapshot.activeId : device.profile?.activeId;
  const legacy = gt`Original chats`;
  const label = !enabled
    ? null
    : activeId === "legacy"
      ? legacy
      : activeId === null
        ? gt`Locked`
        : active?.name;
  return (
    <>
      <div className="px-2">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              aria-haspopup="dialog"
              title={device.label}
              onClick={() => {
                setSelected(device.id);
                setOpen(true);
                if (snapshot) query.refresh();
              }}
            >
              {enabled && activeId === null ? <LockIcon /> : <UserRoundIcon />}
              <span>
                <T>Profiles</T>
              </span>
              <span className="ml-auto truncate text-xs text-muted-foreground">{label}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </div>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
      >
        {open ? (
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>
                <T>Chat profiles</T>
              </DialogTitle>
              <DialogDescription>
                <T>
                  Profiles keep chats separate on each host. Projects and provider accounts are
                  shared.
                </T>
              </DialogDescription>
              {devices.length > 1 ? (
                <Select
                  value={device.id}
                  items={devices.map(({ id, label }) => ({ value: id, label }))}
                  disabled={busy}
                  onValueChange={setSelected}
                >
                  <SelectTrigger aria-label={gt`Host`}>
                    <MonitorIcon />
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {devices.map(({ id, label }) => (
                      <SelectItem key={id} value={id}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : (
                <p className="truncate text-xs text-muted-foreground">{device.label}</p>
              )}
            </DialogHeader>
            <DialogPanel>
              {query.error ? (
                <div role="alert" className="space-y-2 text-sm">
                  <p>{query.error}</p>
                  <Button variant="outline" onClick={query.refresh}>
                    <T>Retry</T>
                  </Button>
                </div>
              ) : snapshot ? (
                <ProfileActions
                  key={device.id}
                  environmentId={device.id}
                  snapshot={snapshot}
                  legacy={legacy}
                  canManage={device.canCreate}
                  busy={busy}
                  setBusy={setBusy}
                />
              ) : (
                <Spinner />
              )}
            </DialogPanel>
          </DialogPopup>
        ) : null}
      </Dialog>
    </>
  );
}

type Action =
  | { kind: "unlock"; profile: LocalProfile }
  | { kind: "create" | "lock" | "legacy" | "password" | "connect" | "disconnect" };

function ProfileActions({
  environmentId,
  snapshot,
  canManage,
  legacy,
  busy,
  setBusy,
}: {
  environmentId: EnvironmentId;
  snapshot: LocalProfilesSnapshot;
  canManage: boolean;
  legacy: string;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}) {
  const gt = useGT();
  const [action, setAction] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const options = { reportFailure: false, reportDefect: false };
  const create = useAtomCommand(profiles.create, options);
  const unlock = useAtomCommand(profiles.unlock, options);
  const lock = useAtomCommand(profiles.lock, options);
  const changePassword = useAtomCommand(profiles.changePassword, options);
  const assignGitHub = useAtomCommand(profiles.assignGitHub, options);
  const active = snapshot.profiles.find((profile) => profile.id === snapshot.activeId);
  const begin = (next: Action | null) => {
    setAction(next);
    setError(null);
    setNotice(null);
  };
  const submit = async (choice: Action, form: FormData) => {
    if (busy) return;
    const field = (name: string) => String(form.get(name) ?? "");
    const current = Redacted.make(field("current"));
    const password = Redacted.make(field("password"));
    if (
      (choice.kind === "create" || choice.kind === "password") &&
      field("password") !== field("repeat")
    ) {
      setError(gt`The passwords don't match.`);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    const run = () => {
      switch (choice.kind) {
        case "create":
          return create({ environmentId, input: { name: field("name").trim(), password } });
        case "lock":
          return lock({ environmentId, input: {} });
        case "legacy":
          return unlock({ environmentId, input: { id: "legacy", password: Redacted.make("") } });
        case "unlock":
          return unlock({ environmentId, input: { id: choice.profile.id, password: current } });
        case "password":
          return changePassword({
            environmentId,
            input: { id: active?.id ?? "", password: current, newPassword: password },
          });
        case "connect":
        case "disconnect":
          return assignGitHub({
            environmentId,
            input: {
              password: current,
              token: Redacted.make(choice.kind === "connect" ? field("token").trim() : ""),
            },
          });
      }
    };
    const result = await run();
    setBusy(false);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error && cause.message ? cause.message : gt`Couldn't update the profile.`,
      );
      return;
    }
    if (result.value.activeId !== snapshot.activeId || result.value.enabled !== snapshot.enabled) {
      if (!switchProfileStorage(new Map(profileHints).set(environmentId, result.value.activeId))) {
        setError(gt`Allow session storage and reload to use profiles.`);
      }
      return;
    }
    begin(null);
    setNotice(
      choice.kind === "password"
        ? gt`Password updated.`
        : choice.kind === "disconnect"
          ? gt`GitHub disconnected.`
          : gt`GitHub connected.`,
    );
    if (choice.kind === "connect" || choice.kind === "disconnect") window.location.reload();
  };
  const failed = error ? (
    <p className="text-sm text-destructive" role="alert">
      {error}
    </p>
  ) : null;
  if (action) {
    const title =
      action.kind === "unlock"
        ? gt`Unlock ${{ name: action.profile.name }}`
        : action.kind === "create"
          ? gt`Create profile`
          : action.kind === "password"
            ? gt`Change password`
            : action.kind === "disconnect"
              ? gt`Disconnect GitHub`
              : gt`Connect GitHub`;
    return (
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(action, new FormData(event.currentTarget));
        }}
      >
        <h3 className="truncate text-sm font-medium">{title}</h3>
        {action.kind === "create" ? (
          <div className="grid gap-2">
            <Label htmlFor="profile-name">
              <T>Profile name</T>
            </Label>
            <Input
              id="profile-name"
              name="name"
              autoComplete="username"
              required
              maxLength={64}
              pattern=".*\S.*"
            />
          </div>
        ) : (
          <div className="grid gap-2">
            <Label htmlFor="profile-current">
              <T>Profile password</T>
            </Label>
            <Input
              id="profile-current"
              type="password"
              autoComplete="current-password"
              name="current"
              required
            />
          </div>
        )}
        {action.kind === "create" || action.kind === "password" ? (
          <div className="grid gap-2">
            <Label htmlFor="profile-password">
              <T>New password</T>
            </Label>
            <Input
              id="profile-password"
              type="password"
              autoComplete="new-password"
              name="password"
              required
              minLength={8}
              placeholder={gt`At least 8 characters`}
            />
            <Label htmlFor="profile-repeat">
              <T>Confirm password</T>
            </Label>
            <Input
              id="profile-repeat"
              type="password"
              autoComplete="new-password"
              name="repeat"
              required
              minLength={8}
            />
          </div>
        ) : null}
        {action.kind === "connect" ? (
          <div className="grid gap-2">
            <Label htmlFor="profile-token">
              <T>GitHub personal access token</T>
            </Label>
            <Input
              id="profile-token"
              type="password"
              autoComplete="off"
              name="token"
              pattern=".*\S.*"
              required
            />
            <p className="text-xs text-muted-foreground">
              <T>The host verifies the token with GitHub and saves it for this profile.</T>
            </p>
          </div>
        ) : null}
        {failed}
        <div className="flex items-center justify-end gap-2">
          <Button type="button" disabled={busy} variant="outline" onClick={() => begin(null)}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? <Spinner /> : null}
            {title}
          </Button>
        </div>
      </form>
    );
  }
  return (
    <div className="space-y-3">
      {snapshot.enabled ? (
        <div className="divide-y rounded-lg border">
          {[...snapshot.profiles, { id: "legacy", name: legacy }].map((profile) => (
            <div className="flex items-center gap-2 px-3 py-2" key={profile.id}>
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{profile.name}</span>
              {snapshot.activeId === profile.id ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void submit({ kind: "lock" }, new FormData())}
                >
                  <LockIcon />
                  <T>Lock</T>
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    if (profile.id === "legacy") void submit({ kind: "legacy" }, new FormData());
                    else begin({ kind: "unlock", profile });
                  }}
                >
                  {profile.id === "legacy" ? gt`Open` : gt`Unlock`}
                </Button>
              )}
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm">
          <T>
            Creating the first profile keeps existing chats available under Original chats without a
            password.
          </T>
        </p>
      )}
      {canManage ? (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => begin({ kind: "create" })}
        >
          <PlusIcon />
          <T>Create profile</T>
        </Button>
      ) : null}
      {active ? (
        <div className="space-y-2 rounded-lg border p-3">
          <p className="flex items-center gap-2 text-sm font-medium">
            <CheckIcon className="size-4" />
            <span className="truncate">{active.name}</span>
          </p>
          <p className="text-xs text-muted-foreground">
            {active.githubLogin
              ? gt`GitHub connected as @${{ login: active.githubLogin }}`
              : gt`No GitHub account connected to this profile.`}
          </p>
          {canManage ? (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => begin({ kind: "password" })}
              >
                <KeyRoundIcon />
                <T>Change password</T>
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => begin({ kind: active.githubLogin ? "disconnect" : "connect" })}
              >
                <LinkIcon />
                {active.githubLogin ? gt`Disconnect GitHub` : gt`Connect GitHub`}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        <T>Switching or locking reloads this window. Running chats continue on the host.</T>
      </p>
      {failed}
      {notice ? (
        <p role="status" className="text-sm">
          {notice}
        </p>
      ) : null}
    </div>
  );
}
