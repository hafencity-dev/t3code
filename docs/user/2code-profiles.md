# Chat profiles on a shared 2code host

On web or desktop, open **Profiles** in the sidebar and choose the shared host. Select **Create profile** and choose a name and a password of at least eight characters. Keep the password somewhere safe. There is no password reset.

The first profile turns on profiles for that host. Anyone already connected to the host can still open **Original chats** without a password. New chats started there are also shared. To keep a conversation private, check the profile name in the sidebar before starting it.

On another device, connect to the same host, select the existing profile and choose **Unlock**. On mobile, open the host in Settings. A different host has its own profiles. Older clients need an update to unlock a profile.

After unlocking a profile, you can leave 2code idle, reconnect or restart the host. T3 Connect remembers your choice on each approved device. The host’s desktop app remembers its own choice. In other browsers and clients, the selection lasts for the authenticated session. A new browser session or a device that you remove and approve again needs another unlock.

Choose **Lock** before handing your device to someone else. It stays locked after a restart. Switching profiles reloads the window and leaves running agents on the host. **Change password** locks the profile on all other devices. Private chats do not send activity notifications through the shared relay.

## Connect GitHub

Open **Profiles** on web or desktop and unlock your profile. Choose **Connect GitHub**, enter the profile password and a personal access token for your GitHub.com account. Check the displayed GitHub login. Use **Disconnect GitHub** to remove the mapping.

Choose a token that grants only the repository access you need. The host verifies the login, but GitHub checks repository permissions when you perform each operation. While profiles are enabled, connect GitHub before using 2code's GitHub panel or fetching, cloning or pushing GitHub repositories. Original chats and unattended operations without a profile cannot use the host's GitHub login.

## What stays shared

Projects, local checkouts, provider accounts and their quotas are shared. A profile does not change the operating system user, commit authorship or credentials used by commands an agent or a person runs in a shell. Use these profiles with people you trust to access the host. Existing guest links keep their normal expiry.
