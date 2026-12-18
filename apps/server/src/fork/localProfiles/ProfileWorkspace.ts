import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ProfileAccess from "./ProfileAccess.ts";
import { profileGitEnvironment, type profileHome } from "./ProfileHome.ts";

const make = Effect.gen(function* () {
  const { owners, profiles } = yield* ProfileAccess.load;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const host = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const gh = yield* Effect.cached(
    resolveCommandPath("gh", {
      env: {
        PATH: (host.PATH ?? "")
          .split(":")
          .filter((p) => path.isAbsolute(p))
          .join(":"),
      },
    }).pipe(
      Effect.provideService(Path.Path, path),
      Effect.provideService(FileSystem.FileSystem, fs),
    ),
  );

  return Effect.fn("ProfileWorkspace.forThread")(function* (threadId: string | null) {
    if (!threadId || !profiles.enabled() || platform === "win32") return undefined;
    return yield* profiles.workspace(owners.ownerOf(threadId), yield* gh, home);
  });
});

export const Workspace = Context.Reference<Effect.Success<typeof make>>("2code/ProfileWorkspace", {
  defaultValue: () => () => Effect.undefined,
});
export const layer = Layer.effect(Workspace, make);

export function commandPaths(
  paths: ReturnType<typeof profileHome>,
  searchPath: string | undefined,
) {
  const { home, bin } = paths;
  return {
    ZDOTDIR: home,
    PATH: [
      bin,
      home + "/.local/bin",
      ...(searchPath ?? "/usr/bin:/bin").split(":").filter((p) => p.startsWith("/")),
    ].join(":"),
    XDG_CONFIG_HOME: home + "/.config",
    XDG_STATE_HOME: home + "/.local/state",
    XDG_DATA_HOME: home + "/.local/share",
    XDG_CACHE_HOME: home + "/.cache",
    GH_CONFIG_DIR: home + "/.config/gh",

    ...profileGitEnvironment(paths),
  };
}

// Keep the provider's own home and authentication. Route developer tools to the same files
// as the interactive terminal, even for CLIs that do not use XDG directories.
const agentPaths = (paths: ReturnType<typeof profileHome>, path: string | undefined) => ({
  ...commandPaths(paths, path),
  GIT_CONFIG_GLOBAL: paths.home + "/.gitconfig",
  AWS_CONFIG_FILE: paths.home + "/.aws/config",
  AWS_SHARED_CREDENTIALS_FILE: paths.home + "/.aws/credentials",
  DOCKER_CONFIG: paths.home + "/.docker",
  KUBECONFIG: paths.home + "/.kube/config",
  NPM_CONFIG_USERCONFIG: paths.home + "/.npmrc",
  CLOUDSDK_CONFIG: paths.home + "/.config/gcloud",
});

const reserved =
  /^(?:GH_|GITHUB_|GIT_|SSH_|XDG_|AWS_|DOCKER_|CLOUDSDK_|NPM_|NODE_AUTH_TOKEN$|BASH_ENV$|ENV$|HISTFILE$)/iu;
export const agentEnvironment = Effect.gen(function* () {
  const workspace = yield* Workspace;
  return Effect.fn("ProfileWorkspace.agent")(function* (
    id: string | undefined,
    base: NodeJS.ProcessEnv,
  ) {
    if (!id) return base;
    const paths = yield* workspace(id);
    if (!paths) return base;
    const credentials = Object.entries(base).filter(
      ([key]) =>
        (base.CLAUDE_CODE_USE_BEDROCK && key.startsWith("AWS_")) ||
        (base.CLAUDE_CODE_USE_VERTEX && key.startsWith("CLOUDSDK_")),
    );
    return {
      ...Object.fromEntries(Object.entries(base).filter(([key]) => !reserved.test(key))),
      ...agentPaths(paths, base.PATH),
      ...Object.fromEntries(credentials),
    };
  });
});

export const codexShellConfig = Effect.gen(function* () {
  const workspace = yield* Workspace;
  return Effect.fn("ProfileWorkspace.codex")(function* (
    id: string | null,
    environment: NodeJS.ProcessEnv,
  ) {
    const paths = yield* workspace(id);
    if (!paths) return {};
    // Only paths go into Codex's per-thread settings. Its app-server is shared across profiles.
    const values = {
      ...agentPaths(paths, environment.PATH),
      HOME: paths.home,
    };
    return Object.fromEntries([
      ...Object.keys(environment)
        .filter((key) => reserved.test(key) && /^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(key))
        .map((key) => ["shell_environment_policy.set." + key, ""]),
      ...Object.entries(values).map(([key, value]) => [
        "shell_environment_policy.set." + key,
        value,
      ]),
    ]);
  });
});
