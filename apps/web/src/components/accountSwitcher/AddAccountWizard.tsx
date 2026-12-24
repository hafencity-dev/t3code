import { RegistryContext } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderAccount,
  ProviderAccountGroup,
  ProviderAccountId,
} from "@t3tools/contracts/providerAccounts";
import {
  CheckCircle2Icon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  ExternalLinkIcon,
  InfoIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { T, getMessages, msg, useGT } from "gt-react";
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Label } from "../ui/label";
import { QRCodeSvg } from "../ui/qr-code";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from "../ui/wizard";
import {
  ACCOUNT_DRIVER_LABELS,
  loginWizardView,
  nextLoginPrompt,
  type LoginPrompt,
} from "./accounts.logic";
import { providerAccountsEnvironment } from "./state";
import { SwitchAccountAction } from "./SwitchAccountAction";

let loginAttempt = 0;

function nextLoginAttempt() {
  return ++loginAttempt;
}

type LoginEventsAtom = ReturnType<typeof providerAccountsEnvironment.loginEvents>;

const BROWSER_HINT = {
  claudeAgent:
    "Already signed in to claude.ai in this browser? Sign out first or use a private window, or you'll add the same account again.",
  codex:
    "Already signed in to chatgpt.com in this browser? Sign out first or use a private window, or you'll add the same account again.",
} as const;

function CopyAction({
  value,
  label,
  iconOnly = false,
}: {
  value: string;
  label: string;
  iconOnly?: boolean;
}) {
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <Button
      size={iconOnly ? "icon-sm" : "sm"}
      variant="outline"
      aria-label={label}
      onClick={() => copyToClipboard(value)}
    >
      {isCopied ? <CheckIcon /> : <CopyIcon />}
      {iconOnly ? null : label}
    </Button>
  );
}

function openSignInPage(url: string) {
  void ensureLocalApi()
    .shell.openExternal(url)
    .catch(async () => {
      const m = await getMessages();
      toastManager.add({
        type: "error",
        title: m(msg`Couldn't open the sign-in page`),
        description: m(msg`Copy the link into your browser instead.`),
      });
    });
}

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function Step({ index, children }: { index: number; children: ReactNode }) {
  return (
    <li className="flex min-w-0 gap-3">
      <span
        aria-hidden
        className="grid size-5 shrink-0 place-items-center rounded-full bg-muted text-xs font-medium tabular-nums"
      >
        {index}
      </span>
      <div className="grid min-w-0 flex-1 gap-2 text-sm">{children}</div>
    </li>
  );
}

function LinkActions({ url }: { url: string }) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap gap-2">
      <Button size="sm" onClick={() => openSignInPage(url)}>
        <ExternalLinkIcon />
        <T>Open sign-in page</T>
      </Button>
      <CopyAction value={url} label={gt`Copy link`} />
    </div>
  );
}

/**
 * Nested sign-in dialog. Adds a new account, or signs an existing one in again (`account`).
 * Closing it at any step cancels the login. The login atom is created once per attempt and
 * held in state: a fresh lookup must never start a second server login.
 */
export function AddAccountWizard({
  open,
  onOpenChange,
  environmentId,
  deviceLabel,
  group,
  account,
  onSwitchStart,
  onSwitchEnd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environmentId: EnvironmentId;
  deviceLabel: string;
  group: ProviderAccountGroup;
  account?: ProviderAccount | undefined;
  onSwitchStart?: (accountId: ProviderAccountId) => void;
  onSwitchEnd?: (accountId: ProviderAccountId) => void;
}) {
  const gt = useGT();
  const driver = group.driver;
  const provider = ACCOUNT_DRIVER_LABELS[driver];
  const relogin = account !== undefined;
  const [name, setName] = useState("");
  const createAttempt = (label: string) =>
    providerAccountsEnvironment.loginEvents({
      environmentId,
      input: {
        driver,
        // New attempts need a new account: failed/cancelled new homes are cleaned up by the server.
        ...(account ? { accountId: account.id } : {}),
        ...(account?.email ? { email: account.email } : {}),
        ...(label ? { label } : {}),
        attempt: nextLoginAttempt(),
      },
    });
  // Re-login starts immediately: the user already chose the action.
  const [eventAtom, setEventAtom] = useState<LoginEventsAtom | null>(() =>
    relogin ? createAttempt("") : null,
  );
  const [loginId, setLoginId] = useState<string | null>(null);
  // The last link or code stays visible while the account is verified after sign-in.
  const [prompt, setPrompt] = useState<LoginPrompt | null>(null);
  const registry = useContext(RegistryContext);
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submittedLoginId = useRef<string | null>(null);
  const nameId = useId();
  const events = useEnvironmentQuery(eventAtom);
  const event = events.data;
  const submit = useAtomCommand(providerAccountsEnvironment.submitLoginCode, {
    reportFailure: false,
  });
  const cancelLogin = useAtomCommand(providerAccountsEnvironment.cancelLogin, {
    reportFailure: false,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to every server login event so render batching cannot drop its ID or prompt.
  useEffect(() => {
    if (!eventAtom) return;
    return registry.subscribe(
      eventAtom,
      (result) => {
        if (result._tag !== "Success") return;
        const loginEvent = result.value;
        if (loginEvent._tag === "started") setLoginId(loginEvent.loginId);
        setPrompt((previous) => nextLoginPrompt(previous, loginEvent));
      },
      { immediate: true },
    );
  }, [eventAtom, registry]);
  const start = () => {
    submittedLoginId.current = null;
    setSubmitting(false);
    setCode("");
    setLoginId(null);
    setPrompt(null);
    setEventAtom(createAttempt(name.trim()));
  };
  const view = loginWizardView({
    started: eventAtom !== null || relogin,
    prompt,
    event,
    error: events.error,
  });
  const completed = view.kind === "completed" ? view.completed : null;
  const close = () => {
    // Unsubscribing also cancels the server process, including before started arrives.
    if (!completed && loginId) void cancelLogin({ environmentId, input: { loginId } });
    setEventAtom(null);
    setLoginId(null);
    onOpenChange(false);
  };
  const confirm = async () => {
    if (
      !loginId ||
      !code.trim() ||
      submittedLoginId.current === loginId ||
      view.kind !== "prompt" ||
      view.verifying
    )
      return;
    // Lock synchronously: repeated Enter presses can arrive before React renders.
    submittedLoginId.current = loginId;
    setSubmitting(true);
    const result = await submit({ environmentId, input: { loginId, code: code.trim() } });
    if (result._tag === "Failure" && submittedLoginId.current === loginId) {
      submittedLoginId.current = null;
      setSubmitting(false);
    }
    if (result._tag === "Success") setCode("");
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Couldn't submit the code`,
        description: error instanceof Error ? error.message : gt`Please try again.`,
      });
    }
  };
  const failed = view.kind === "failed" ? view.message : null;
  const link = view.kind === "prompt" ? view.prompt : null;
  const verifying = view.kind === "prompt" && (view.verifying || submitting);
  const steps = relogin ? ["Sign in", "Done"] : ["Name", "Sign in", "Done"];
  const currentStep = completed ? steps.length - 1 : eventAtom || relogin ? steps.length - 2 : 0;
  const active = group.accounts.find((candidate) => candidate.active);
  const saved = completed
    ? group.accounts.find((candidate) => candidate.id === completed.accountId)
    : undefined;
  const finalLabel =
    account?.label ?? saved?.label ?? (name.trim() || completed?.email || provider);
  const title = relogin
    ? `Sign in to ${account.label} again`
    : driver === "antigravity"
      ? gt`Add an Antigravity account`
      : `Add a ${provider} account`;
  const description = relogin
    ? `${account.email ? `Sign in as ${account.email}. Signing in with an account that is already saved under another name is rejected.` : `Sign in with the account saved as ${account.label}.`}${account.active && group.switchMode === "hot" ? " Running sessions pick up the new login from their next request." : ""}`
    : `Sign in with another ${provider} account. Its login is stored on ${deviceLabel}.`;
  const canSwitch =
    completed && !(saved?.active ?? false) && (saved?.status ?? "ready") === "ready";
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <WizardPopup>
        <WizardHeader title={title} description={description}>
          <WizardSteps steps={steps} currentStep={currentStep} />
        </WizardHeader>
        <WizardPanel>
          {view.kind === "name" ? (
            <form
              id={`${nameId}-form`}
              className="grid gap-4"
              onSubmit={(formEvent) => {
                formEvent.preventDefault();
                start();
              }}
            >
              <div className="grid gap-1.5">
                <Label htmlFor={nameId}>
                  <T>Name</T>
                </Label>
                <Input
                  id={nameId}
                  autoFocus
                  placeholder={gt`e.g. Work`}
                  maxLength={40}
                  value={name}
                  onChange={(changeEvent) => setName(changeEvent.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  {driver === "antigravity"
                    ? gt`Give this account a name so you can recognize it when Google does not return an email address.`
                    : gt`Shown in the account list. Leave empty to use the email address.`}
                </p>
              </div>
              <Alert variant="info">
                <InfoIcon />
                <AlertDescription>
                  {driver === "antigravity"
                    ? gt`Choose the personal Google account you want to add on the Google sign-in page.`
                    : BROWSER_HINT[driver]}
                </AlertDescription>
              </Alert>
            </form>
          ) : failed ? (
            <Alert variant="error">
              <TriangleAlertIcon />
              <AlertTitle>
                <T>Sign-in didn't finish</T>
              </AlertTitle>
              <AlertDescription>{failed}</AlertDescription>
            </Alert>
          ) : completed ? (
            <div className="flex gap-3">
              <CheckCircle2Icon aria-hidden className="mt-0.5 size-5 shrink-0 text-success" />
              <div className="grid gap-1">
                <p className="text-sm font-medium">
                  {relogin
                    ? gt`${{ finalLabel }} is signed in again.`
                    : gt`${{ finalLabel }} is ready`}
                </p>
                {completed.email ? (
                  <p className="text-sm text-muted-foreground">{gt`Signed in as ${{ email: completed.email }}.`}</p>
                ) : null}
                {relogin ? null : (
                  <p className="text-sm text-muted-foreground">
                    {group.switchMode === "hot"
                      ? gt`Switch now to use it from the next request. Running sessions keep going.`
                      : gt`Switching restarts ${{ provider }}.`}
                  </p>
                )}
              </div>
            </div>
          ) : !link ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
              <Spinner size="sm" />
              {view.kind === "verifying" ? gt`Checking the account…` : gt`Getting a sign-in link…`}
            </p>
          ) : (
            <div className="grid gap-4">
              <div className="flex items-start gap-4">
                <div className="grid min-w-0 flex-1 gap-4">
                  {link._tag === "deviceCode" ? (
                    <div className="flex items-center justify-between rounded-lg border bg-muted/40 p-4">
                      <code className="font-mono text-2xl tracking-widest">{link.userCode}</code>
                      <CopyAction value={link.userCode} label={gt`Copy code`} iconOnly />
                    </div>
                  ) : null}
                  <ol className="grid gap-4">
                    <Step index={1}>
                      <p className="font-medium">
                        {link._tag === "deviceCode" ? (
                          <>
                            <T>Open</T>{" "}
                            <a
                              className="underline underline-offset-2"
                              href={link.url}
                              target="_blank"
                              rel="noreferrer"
                              onClick={(clickEvent) => {
                                clickEvent.preventDefault();
                                openSignInPage(link.url);
                              }}
                            >
                              {hostOf(link.url)}
                            </a>
                          </>
                        ) : (
                          gt`Open the sign-in page`
                        )}
                      </p>
                      <LinkActions url={link.url} />
                      <p className="text-xs break-all text-muted-foreground">{link.url}</p>
                    </Step>
                    {link._tag === "browser" ? (
                      <>
                        <Step index={2}>
                          <p>
                            <T>Sign in with the account you want to add.</T>
                          </p>
                        </Step>
                        <Step index={3}>
                          <p className="font-medium">
                            {driver === "antigravity"
                              ? gt`Paste the code or the complete URL from Google’s confirmation page.`
                              : gt`Paste the code shown after sign-in`}
                          </p>
                          <form
                            onSubmit={(submitEvent) => {
                              submitEvent.preventDefault();
                              void confirm();
                            }}
                          >
                            <InputGroup>
                              <InputGroupInput
                                aria-label={gt`Sign-in code`}
                                placeholder={
                                  driver === "antigravity" ? gt`Paste code or URL` : gt`Paste code`
                                }
                                value={code}
                                disabled={submitting || verifying}
                                onChange={(changeEvent) => setCode(changeEvent.target.value)}
                              />
                              <InputGroupAddon align="inline-end">
                                <Button
                                  size="xs"
                                  type="submit"
                                  disabled={!code.trim() || !loginId || submitting || verifying}
                                >
                                  {submitting ? <Spinner /> : null}
                                  <T>Confirm</T>
                                </Button>
                              </InputGroupAddon>
                            </InputGroup>
                          </form>
                        </Step>
                      </>
                    ) : (
                      <Step index={2}>
                        <p>
                          <T>Enter the code above and approve the sign-in.</T>
                        </p>
                      </Step>
                    )}
                  </ol>
                </div>
                <div className="hidden shrink-0 sm:block">
                  <QRCodeSvg value={link.url} size={112} title={gt`Sign-in link`} />
                </div>
              </div>
              <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
                {verifying ? (
                  <>
                    <Spinner size="xs" />
                    <T>Checking the account…</T>
                  </>
                ) : (
                  <>
                    <ClockIcon aria-hidden className="size-3.5" />
                    {link._tag === "browser"
                      ? gt`Waiting for the code…`
                      : gt`Waiting for you to approve in the browser…`}
                  </>
                )}
              </p>
            </div>
          )}
        </WizardPanel>
        <WizardFooter>
          {completed ? (
            relogin ? (
              <>
                <Button variant="outline" onClick={close}>
                  <T>Done</T>
                </Button>
                {canSwitch ? (
                  <SwitchAccountAction
                    environmentId={environmentId}
                    driver={group.driver}
                    switchMode={group.switchMode}
                    accountId={completed.accountId}
                    label={finalLabel}
                    size="default"
                    onSwitched={close}
                    {...(onSwitchStart ? { onStart: onSwitchStart } : {})}
                    {...(onSwitchEnd ? { onEnd: onSwitchEnd } : {})}
                  >
                    {gt`Switch to ${{ finalLabel }}`}
                  </SwitchAccountAction>
                ) : null}
              </>
            ) : (
              <>
                <Button variant="outline" onClick={close}>
                  {active ? gt`Keep ${{ label: active.label }}` : gt`Keep current account`}
                </Button>
                {canSwitch ? (
                  <SwitchAccountAction
                    environmentId={environmentId}
                    driver={group.driver}
                    switchMode={group.switchMode}
                    accountId={completed.accountId}
                    label={finalLabel}
                    size="default"
                    onSwitched={close}
                    {...(onSwitchStart ? { onStart: onSwitchStart } : {})}
                    {...(onSwitchEnd ? { onEnd: onSwitchEnd } : {})}
                  >
                    {gt`Switch to ${{ finalLabel }}`}
                  </SwitchAccountAction>
                ) : null}
              </>
            )
          ) : failed ? (
            <>
              <Button variant="outline" onClick={close}>
                <T>Cancel</T>
              </Button>
              <Button onClick={start}>
                <T>Try again</T>
              </Button>
            </>
          ) : view.kind === "name" ? (
            <>
              <Button variant="outline" onClick={close}>
                <T>Cancel</T>
              </Button>
              <Button type="submit" form={`${nameId}-form`}>
                <T>Start sign-in</T>
              </Button>
            </>
          ) : (
            <Button variant="outline" onClick={close}>
              <T>Cancel</T>
            </Button>
          )}
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}
