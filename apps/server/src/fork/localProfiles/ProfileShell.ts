import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { ServerConfig } from "../../config.ts";
import { resolveProviderAccountConfig } from "../../provider/accounts/ProviderAccountSwitch.ts";
import { resolveAntigravityInstanceDirectories } from "../../provider/antigravityAuthSupport.ts";
import { resolveClaudeHomePath } from "../../provider/Drivers/ClaudeHome.ts";
import {
  resolveCodexHomeLayout,
  withCodexSqliteHome,
} from "../../provider/Drivers/CodexHomeLayout.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { Workspace, commandPaths } from "./ProfileWorkspace.ts";
import type { profileHome } from "./ProfileHome.ts";

const inherited = new Set([
  "TERM",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "COLORTERM",
  "LANG",
  "LANGUAGE",
  "TZ",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMP",
  "TEMP",
  "TMPDIR",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "BROWSER",
  "T3CODE_THREAD_ID",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "DEVELOPER_DIR",
  "SDKROOT",
  "HOMEBREW_PREFIX",
  "HOMEBREW_CELLAR",
  "HOMEBREW_REPOSITORY",
  "JAVA_HOME",
]);

export function shellEnvironment(
  paths: ReturnType<typeof profileHome>,
  original: NodeJS.ProcessEnv,
  explicit: Record<string, string> | null,
  providers: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const { home } = paths;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) continue;
    if (
      inherited.has(key) ||
      key.startsWith("LC_") ||
      (explicit &&
        Object.hasOwn(explicit, key) &&
        !/^(?:GH_|GITHUB_|GIT_|SSH_|XDG_|BASH_ENV$|ENV$|USERPROFILE$|HISTFILE$)/u.test(key))
    ) {
      env[key] = value;
    }
  }
  return {
    ...providers,
    ...env,
    HOME: home,
    ...commandPaths(paths, original.PATH),
  };
}

export const makeProfileShell = Effect.gen(function* () {
  const workspace = yield* Workspace;
  const settings = yield* ServerSettingsService;
  const { stateDir } = yield* ServerConfig;
  const path = yield* Path.Path;
  const host = yield* HostProcess.Environment;

  const directories = yield* Effect.cached(
    resolveAntigravityInstanceDirectories(
      stateDir,
      defaultInstanceIdForDriver(ProviderDriverKind.make("antigravity")),
    ).pipe(Effect.provide(Digest.layerWebCrypto), Effect.provideService(Path.Path, path)),
  );
  return Effect.fn("ProfileShell.forThread")(function* (
    threadId: string,
    original: NodeJS.ProcessEnv,
    explicit: Record<string, string> | null,
  ) {
    const paths = yield* workspace(threadId);
    if (!paths) return original;
    const current = yield* settings.getSettings;
    const codex = yield* resolveProviderAccountConfig(current, "codex");
    const claude = yield* resolveProviderAccountConfig(current, "claudeAgent");
    const agy = yield* resolveProviderAccountConfig(current, "antigravity");
    const inheritedHome = host.CODEX_HOME?.trim() || undefined;
    const layout = yield* resolveCodexHomeLayout(
      !codex.homePath.trim() && codex.shadowHomePath.trim() && inheritedHome
        ? { ...codex, homePath: inheritedHome }
        : codex,
    ).pipe(Effect.provideService(Path.Path, path));
    // Provider-specific terminals already resolved their own layout in TerminalManager.
    const sqliteHome = explicit?.CODEX_HOME
      ? original.CODEX_SQLITE_HOME
      : withCodexSqliteHome(layout, original).CODEX_SQLITE_HOME;
    const claudeDir =
      claude.homePath.trim() || host.CLAUDE_CONFIG_DIR
        ? yield* resolveClaudeHomePath(claude, host).pipe(Effect.provideService(Path.Path, path))
        : undefined;
    return shellEnvironment(paths, original, explicit, {
      CODEX_HOME: layout.effectiveHomePath ?? inheritedHome ?? layout.sharedHomePath,
      ...(sqliteHome ? { CODEX_SQLITE_HOME: sqliteHome } : {}),
      ...(claudeDir ? { CLAUDE_CONFIG_DIR: claudeDir } : {}),
      GEMINI_HOME: agy.accountHomePath?.trim() || (yield* directories).profile,
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    });
  });
});
