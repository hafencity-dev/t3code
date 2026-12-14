# Account Switcher

Save several Claude Code, Codex, and Google Antigravity accounts and switch between them when one runs low. Open
**Accounts** in the sidebar, below the usage stats.

The sidebar manages Codex logins when the default Codex instance uses CLI credentials. If it uses
a managed ChatGPT connection, select the account from the thread’s model picker. See
[Use multiple accounts](./providers-codex.md#use-multiple-accounts).

## Add an account

1. Open **Accounts** and select **Add account** next to the provider you want to use.
2. Optionally enter a name, then select **Start sign-in**. Without a name, the account is listed
   by its email address when the provider supplies one. Give Google accounts distinct names.
3. Codex: open the link (or scan the QR code) and enter the device code. Claude Code: open the
   link, sign in, and paste the code shown in the browser back into the dialog. For Antigravity,
   choose your personal Google account and paste the code or full confirmation URL.

Antigravity can show your Google email when the CLI reports it and usage access is enabled. Check the email on Google's sign-in page when adding a profile. Two profiles signed in to the same Google account share its quota.

When the provider supplies a stable identity, the switcher checks for a login that is already saved. If your browser is still signed in to claude.ai or
chatgpt.com with another saved account, sign out there first or use a private window. A copy saved
before this check shows **Same account as …** with **Remove**.

Your existing login appears as **Default**. Each saved account keeps its own login on the T3
environment that runs the provider. Logins never leave that machine, so this also works from the
web, desktop, and remote clients.

Codex device login must be allowed for your ChatGPT account or workspace. Codex must store its
credentials in `auth.json`; the keyring credential store is not supported.

## Manage accounts

Rename an account, sign in to it again, or remove it from its **⋯** menu. Signing in again is how
you repair an expired or signed-out login. The original login (**Default**) can't be removed. To
remove the account in use, switch to another one first.

On macOS, **Default** can use Antigravity's existing Keychain login. If another saved Google
account asks you to sign in again after an update, open its **⋯ → Sign in again** menu and choose
that account on Google's sign-in page. This saves a separate login for that profile.

Use **Refresh usage** to check either the active account or a saved account. If a check fails,
the last measured values stay visible with their original age. Refreshes share a request budget,
and a rate-limit response pauses further checks until the displayed retry time; repeated clicks
or another connected client cannot bypass that pause.

## Switch

Select **Switch** on an account. Each account shows its 5-hour and weekly usage and when they reset.
For Claude Code, **Weekly** is the all-model weekly limit; model-specific weekly limits (such as
Fable) appear when you hover it. With **Include Fable quota** enabled, the weekly column shows
the lower of the all-model and Fable balances.
**Best option** marks the account automatic switching would move to next. Claude prioritizes
accounts with usable 5-hour quota, then uses the earliest weekly reset among eligible accounts
with the same priority.

- **Claude Code** switches in place, like running `claude auth login` in a terminal. Running
  sessions keep going and use the new account from their next request. On macOS this can take up
  to about 30 seconds.
- **Codex and Antigravity** restart their respective provider. If turns are running, the dialog asks before stopping them.

Threads keep their history after a switch. The first turn after switching rebuilds the prompt cache
on the new account.

If you sign in with a different Claude account in a terminal, the switcher saves that login as a
new account the next time you switch.

## Automatic switching

For **Antigravity**, choose the model group whose allowance should drive switching. **Gemini** is
the default. Choose **Claude/GPT** if you use those models through Antigravity, or **Both model
groups** if you need headroom in both. The five-hour and weekly thresholds apply to Google's
reported limits for the selected group. Enable usage access for Antigravity on that environment
and use Antigravity CLI 1.5.22 or later to read the limits.

If you use Fable as your main agent, turn on **Include Fable quota** under Claude Code’s
**Auto-switch** settings. The weekly threshold then also applies to the reported Fable quota
when switching away from the active account and choosing the next one. This option is off by default.

Turn on **Auto-switch** per provider. It has two thresholds: **5-hour at** (20% left for Claude, 10% for Codex and Antigravity by default)
and **Weekly at** (2% left by default). The weekly threshold is low so each account's weekly quota
gets used almost fully, while still switching before it runs out, so no chat stops mid-turn. When
the active account reaches either threshold, T3 Code switches to the account whose weekly limit
resets soonest and still has headroom. When Claude reports only the all-model weekly limit, that
limit determines when the account switches. If Claude also reports a 5-hour limit, both thresholds
apply. Claude uses accounts with 5-hour quota above the session threshold before weekly-only
accounts. It returns to a 5-hour account once its window resets and usage is confirmed. Existing
Claude thresholds below 20% now use 20%. Within the same group it also switches early,
while the active account is still healthy, when another account's weekly limit resets sooner, so
that quota is used up first. An account is only switched to while it has at least 3 points more
weekly quota left than the weekly threshold (5% with the default 2%), so it never has to switch
away again right after. If that account's 5-hour limit is low, it switches once that limit
resets. An early switch waits at least 5 minutes after the last switch. Once no account has that
much left, auto-switch enters an **Endgame**: each account runs down to 1% of its weekly limit before
it moves on, soonest weekly reset first, and then it waits for the first weekly reset.

Automatic switching waits until running Codex or Antigravity turns finish. A
manual switch does not pause it: once the account you picked reaches a threshold, it switches as
usual. A toast explains every automatic switch.

To keep an account for manual use only, choose **Exclude from auto-switch** in its **⋯** menu.
Auto-switch never moves to it and never marks it **Best option**, but still moves away from it when
it is active and runs low. You can always switch to it yourself, and its 5-hour window still starts
automatically if that is on.

## Start 5-hour windows automatically

A Claude Code 5-hour window only starts with an account's first message. Turn on **Start 5-hour
windows automatically** below Auto-switch in the Claude Code section, and T3 Code sends a short
message with Claude Haiku to each signed-in account as soon as its window can start, so the clock
begins right away and the next reset comes sooner. It covers the active account and your other
saved accounts, skips accounts that are signed out or have no weekly quota left, and uses a tiny
amount of usage. The line below the toggle shows the next start or the last one.

It runs on the T3 environment, so the server must be running for windows to start. It is paused
while an API key or a Bedrock or Vertex setup is configured for Claude Code, because those would be
billed instead of starting a subscription window.

## Activity

Select **Activity** at the top of the Accounts dialog to see what the account switcher did on that
device: manual and automatic switches (with the reason), 5-hour window starts, sign-ins, removed
and renamed accounts, sign-ins and sign-outs in a terminal, and setting changes. Filter by provider
at the top. Each device keeps its last 500 events.

## Usage checks

The active account's usage updates with every turn. Other accounts only change when one of their
limits resets or when they are used, so they are rechecked after a reset or every 30 minutes, one
at a time while the dialog is open. Auto-switch checks an account again before switching to it if
its numbers are more than 10 minutes old. Select the refresh button next to an account to check it
now. Checks are rate limited; after a failure or a provider rate limit the dialog shows when it
will retry and keeps the last known numbers.

## Limits

- The switcher manages the default Claude Code, Codex, and Antigravity instances. For Antigravity, select **Google account** as the sign-in method. Gemini Enterprise, Gemini API key, and Vertex AI connections are managed in provider settings.
- The Claude → Codex routing login is separate and does not switch.
- New Claude accounts copy your MCP server list once. MCP servers that use OAuth need to be signed
  in again per account.
