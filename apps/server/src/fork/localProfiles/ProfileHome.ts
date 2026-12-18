// oxlint-disable effecttsgo/node-builtin-import -- Install private POSIX launchers by atomic rename, without following an existing destination symlink.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

async function install(path: string, value: string, mode = 0o600) {
  const temp = path + "." + NodeCrypto.randomUUID();
  await NodeFSP.writeFile(temp, value, { flag: "wx", mode });
  try {
    await NodeFSP.rename(temp, path);
  } finally {
    await NodeFSP.rm(temp, { force: true });
  }
}

export function profileHome(directory: string, id: string) {
  const root = NodePath.join(directory, "workspaces", id);
  const home = NodePath.join(root, "home");
  const bin = NodePath.join(root, "bin");
  const binding = NodePath.join(root, "github");
  const defaults = NodePath.join(root, "gitconfig");
  return { home, bin, binding, defaults };
}

type Home = ReturnType<typeof profileHome>;

// The binding changes when GitHub is connected or disconnected, including in running shells.
// Only the existing secret store holds the token. Never write it into a launcher or Git config.
export async function bindGitHub(
  paths: Home,
  login: string | undefined,
  credentialPath: string | undefined,
) {
  await install(paths.binding, credentialPath ? credentialPath + "\n" : "");
  await install(
    paths.defaults,
    login ? `[user]\n\tname = ${login}\n\temail = ${login}@users.noreply.github.com\n` : "",
  );
}

export async function prepareProfileHome(paths: Home, gh: string | null, hostHome: string) {
  for (const dir of [
    paths.bin,
    paths.home,
    NodePath.join(paths.home, ".config"),
    NodePath.join(paths.home, ".ssh"),
  ]) {
    await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await NodeFSP.lstat(dir)).isDirectory()) throw new Error("Invalid profile directory.");
  }
  // Setting CLAUDE_CONFIG_DIR explicitly would change the default macOS Keychain service.
  await NodeFSP.symlink(
    NodePath.join(hostHome, ".claude"),
    NodePath.join(paths.home, ".claude"),
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  // macOS path_helper moves system tools ahead of our launchers in login shells.
  for (const file of [".zshrc", ".bash_profile"]) {
    await NodeFSP.writeFile(
      NodePath.join(paths.home, file),
      `export PATH=${quote(paths.bin)}:"$PATH"\n`,
      {
        flag: "wx",
        mode: 0o600,
      },
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  // OpenSSH looks up the OS home even when HOME points to a different profile.
  if (
    await NodeFSP.access("/usr/bin/ssh", NodeFSP.constants.X_OK).then(
      () => true,
      () => false,
    )
  ) {
    const ssh = NodePath.join(paths.home, ".ssh");
    const config = NodePath.join(paths.bin, "ssh_config");
    const sshPath = (name: string) =>
      '"' +
      NodePath.join(ssh, name)
        .replaceAll("\\", "\\\\")
        .replaceAll('"', '\\"')
        .replaceAll("%", "%%") +
      '"';
    await install(
      config,
      [
        "Include " + sshPath("config"),
        "Host *",
        "  UserKnownHostsFile " + sshPath("known_hosts"),
        "  IdentityFile " + sshPath("id_ed25519"),
        "  IdentityFile " + sshPath("id_ecdsa"),
        "  IdentityFile " + sshPath("id_rsa"),
        "  IdentitiesOnly yes",
        "",
      ].join("\n"),
    );
    await install(
      NodePath.join(paths.bin, "ssh"),
      `#!/bin/sh
exec /usr/bin/ssh -F ${quote(config)} "$@"
`,
      0o700,
    );
  }
  const readBinding = `unset token credential
IFS= read -r credential < ${quote(paths.binding)} || exit 1
[ -n "$credential" ] && [ -s "$credential" ] || { echo 'Connect GitHub in your 2code profile.' >&2; exit 1; }
IFS= read -r token < "$credential" || [ -n "$token" ] || exit 1`;
  await install(
    NodePath.join(paths.bin, "gh"),
    `#!/bin/sh
unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN GH_HOST
${
  gh
    ? `${readBinding}
export GH_TOKEN="$token"
exec ${quote(gh)} "$@"`
    : "echo 'Install GitHub CLI on this host to use gh.' >&2; exit 127"
}
`,
    0o700,
  );
  // Git must also work on machines without gh. Never supply a GitHub credential to another origin.
  await install(
    NodePath.join(paths.bin, "git-credential-2code"),
    `#!/bin/sh
[ "$1" = get ] || exit 0
protocol= host=
while IFS= read -r line && [ -n "$line" ]; do
  case "$line" in
    protocol=*) protocol=\${line#protocol=} ;;
    host=*) host=\${line#host=} ;;
  esac
done
[ "$protocol" = https ] || exit 0
case "$host" in github.com|github.com:443) ;; *) exit 0 ;; esac
trap 'printf "quit=true\\n"' EXIT
${readBinding}
trap - EXIT
printf 'username=x-access-token\\npassword=%s\\n' "$token"
`,
    0o700,
  );
}

export function profileGitEnvironment(paths: Home) {
  const config = [
    ["credential.https://github.com.helper", ""],
    [
      "credential.https://github.com.helper",
      "!" + quote(NodePath.join(paths.bin, "git-credential-2code")),
    ],
    ["http.https://github.com/.extraHeader", ""],
    ...[
      "git@github.com:",
      "github.com:",
      "https://github.com:443/",
      "git+ssh://git@github.com/",
      "ssh://github.com/",
      "ssh://github.com:22/",
      "ssh://git@github.com/",
      "ssh://git@github.com:22/",
      "ssh://git@ssh.github.com:443/",
      "git://github.com/",
      "http://github.com/",
    ].map((prefix) => ["url.https://github.com/.insteadOf", prefix]),
  ] as const;
  const env: Record<string, string> = {
    GIT_CONFIG_SYSTEM: paths.defaults,
    GIT_CONFIG_COUNT: String(config.length),
  };
  for (const [i, pair] of config.entries()) {
    env[`GIT_CONFIG_KEY_${i}`] = pair[0]!;
    env[`GIT_CONFIG_VALUE_${i}`] = pair[1]!;
  }
  return env;
}
