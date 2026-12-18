# Chat profiles on a shared 2code host

On web or desktop, open **Profiles** in the sidebar and choose the shared host. Select **Create profile** and choose a name and a password of at least eight characters. Keep the password somewhere safe. There is no password reset.

The first profile turns on profiles for that host. Anyone already connected to the host can still open **Original chats** without a password. New chats started there are also shared. To keep a conversation private, check the profile name in the sidebar before starting it.

On another device, connect to the same host, select the existing profile and choose **Unlock**. On mobile, open the host in Settings. A different host has its own profiles. Older clients need an update to unlock a profile.

After unlocking a profile, you can leave 2code idle, reconnect or restart the host. T3 Connect remembers your choice on each approved device. The host’s desktop app remembers its own choice. In other browsers and clients, the selection lasts for the authenticated session. A new browser session or a device that you remove and approve again needs another unlock.

Choose **Lock** before handing your device to someone else. It stays locked after a restart. Switching profiles reloads the window and leaves running agents on the host. **Change password** locks the profile on all other devices. Private chats do not send activity notifications through the shared relay.

## Connect GitHub

Open **Profiles** on web or desktop and unlock your profile. Choose **Connect GitHub**, enter the profile password and a personal access token for your GitHub.com account. Check the displayed GitHub login. Use **Disconnect GitHub** to remove the mapping.

Choose a token that grants only the repository access you need. The host verifies the login, but GitHub checks repository permissions when you perform each operation. While profiles are enabled, connect GitHub before using 2code's GitHub panel or fetching, cloning or pushing GitHub repositories. Original chats and unattended operations without a profile cannot use the host's GitHub login.

## Use your profile in the terminal

On a Mac or Linux host, unlock your profile and open a **new terminal** in one of your chats. Existing shells keep the environment they started with. The working directory is still the project. Run `echo "$HOME"` to see your personal directory on that host. Your shell settings, history and tools that save logins under your home or XDG directories follow this profile across devices. **Original chats** use one shared directory, so avoid signing in there with a personal account.

- **GitHub** uses the profile connection above for GitHub.com and the host's GitHub CLI. Check it with `gh api user --jq .login`. To switch or disconnect, use **Profiles**. The next command picks up the change. Common GitHub SSH remote URLs use HTTPS for the operation without editing the checkout.
- **Git commits** in the terminal default to the linked login and a GitHub no-reply address. To customize your author, set `git config --global user.name` and `git config --global user.email` with your own values. Check the effective author with `git var GIT_AUTHOR_IDENT`. Repository-local settings apply to everyone using that checkout.
- **Other CLI tools** may need a one-time login in your new terminal. Install personal shell settings in your profile's dotfiles. If the host has `/usr/bin/ssh`, the bundled launcher reads your profile's SSH config and looks for keys under `$HOME/.ssh`. Use absolute paths in SSH config because OpenSSH can expand `~` using the system account.

## What stays shared

Claude, Codex and Antigravity accounts and quotas remain in the host's **Accounts** switcher. Open a new terminal after changing provider accounts. For chat commands, these three integrations also supply profile-specific Git, GitHub, XDG, AWS, npm, Google Cloud, Docker and Kubernetes configuration paths. Provider runtimes keep their own authentication. An external tool, MCP server or integration can use separate settings.

Profiles organize work for a trusted team. They share the operating system user, local checkouts, project files and system keychain. Tools using absolute paths, an OS login, shared daemons or repository credentials can still use shared data. Someone with shell access can read other files owned by that system user. Use separate system users if you need access isolation. Windows hosts keep their existing terminal environment. Existing guest links keep their normal expiry.
