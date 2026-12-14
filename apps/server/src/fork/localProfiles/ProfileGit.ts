// oxlint-disable effecttsgo/node-builtin-import -- Git streams packfiles through a command-scoped loopback endpoint.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import { Current } from "@t3tools/shared/fork/profileGitHub";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

class ProfileGitError extends Schema.TaggedError<ProfileGitError>()("ProfileGitError", {
  cause: Schema.Defect(),
}) {}

const network = new Set(["clone", "fetch", "fetch-pack", "pull", "push", "send-pack", "ls-remote"]);
function networkCommand(args: readonly string[]) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    if (arg === "submodule") return args[i + 1] === "update" ? arg : undefined;
    if (arg === "remote")
      return ["update", "show", "prune"].includes(args[i + 1] ?? "") ? arg : undefined;
    return network.has(arg) ? arg : undefined;
  }
  return undefined;
}

const githubPrefixes = [
  "https://github.com/",
  "https://github.com:443/",
  "http://github.com/",
  "git://github.com/",
  "github.com:",
  "git@github.com:",
  "ssh://github.com/",
  "ssh://git@github.com/",
  "ssh://github.com:22/",
  "ssh://git@github.com:22/",
  "ssh://git@ssh.github.com:443/",
  "git+ssh://git@github.com/",
];

const gitHubUrl =
  /^(?:(?:https?|ssh|git(?:\+ssh)?):\/\/(?:[a-z0-9_.-]+@)?(?:ssh\.)?github\.com(?::\d+)?\/|(?:git@)?github\.com:)([a-z0-9_-]+\/[a-z0-9_.-]+)\/?$/iu;
const route =
  /^\/([a-z0-9_-]+)\/([a-z0-9_.-]+)\/(info\/refs\?service=git-(?:upload|receive)-pack|git-(?:upload|receive)-pack)$/iu;

// Neither the token nor its Authorization header is inherited by Git, filters, hooks or helpers.
function serve(
  secret: string,
  token: Redacted.Redacted<string> | undefined,
  repositories: Set<string>,
  push: boolean,
) {
  return NodeHttp.createServer((request, response) => {
    const deny = (status: number) => {
      if (response.headersSent) return response.destroy();
      response.writeHead(status, { "Content-Type": "text/plain" });
      response.end(
        status === 403 ? "Connect GitHub in your 2code profile." : "Git request refused.",
      );
    };
    const path = request.url?.startsWith(secret) ? request.url.slice(secret.length) : "";
    const match = route.exec(path);
    if (
      !match ||
      match[2] === "." ||
      match[2] === ".." ||
      request.method !== (match[3]?.startsWith("info/") ? "GET" : "POST")
    )
      return deny(404);
    if (
      !token ||
      !repositories.has(`${match[1]}/${match[2]}`) ||
      (!push && match[3]?.includes("receive-pack"))
    )
      return deny(403);
    const headers: NodeHttp.OutgoingHttpHeaders = { "user-agent": "2code Git" };
    for (const key of [
      "git-protocol",
      "content-type",
      "content-length",
      "content-encoding",
      "accept",
    ]) {
      if (request.headers[key] !== undefined) headers[key] = request.headers[key];
    }
    const upstream = NodeHttps.request(
      {
        hostname: "github.com",
        path,
        method: request.method,
        headers,
        auth: `x-access-token:${Redacted.value(token)}`,
        rejectUnauthorized: true,
      },
      (reply) => {
        const type = reply.headers["content-type"];
        if (reply.statusCode !== 200 || !type?.startsWith("application/x-git-")) {
          reply.resume();
          deny(reply.statusCode && reply.statusCode >= 400 ? reply.statusCode : 502);
          return;
        }
        response.writeHead(200, { "content-type": type, "cache-control": "no-store" });
        reply.on("error", () => response.destroy());
        reply.pipe(response);
      },
    );
    upstream.on("error", () => deny(502));
    response.on("close", () => upstream.destroy());
    request.on("error", () => upstream.destroy());
    request.pipe(upstream);
  });
}

export const profileGitArgs = Effect.fnUntraced(function* <E>(
  args: readonly string[],
  readConfig: (args: readonly string[]) => Effect.Effect<
    {
      readonly exitCode: number | null;
      readonly stdout: string;
      readonly stdoutTruncated: boolean;
    },
    E
  >,
) {
  const command = networkCommand(args);
  if (!command) return args;
  const profile = yield* Current;
  if (!profile) return args;
  const globalOptions = args.slice(0, args.indexOf(command));
  const config = yield* readConfig([
    ...globalOptions,
    "config",
    "--null",
    "--get-regexp",
    "^(remote\\..*\\.(url|pushurl)|url\\..*\\.(insteadof|pushinsteadof))$",
  ]);
  if ((config.exitCode !== 0 && config.exitCode !== 1) || config.stdoutTruncated)
    return yield* new ProfileGitError({ cause: "Could not read Git remotes." });
  const candidates = [...args];
  const aliases = new Map<string, string>();
  const push = command === "push" || command === "send-pack";
  if (command === "submodule") {
    const submodules = yield* readConfig([
      ...globalOptions,
      "config",
      "-f",
      ".gitmodules",
      "--null",
      "--get-regexp",
      "^submodule\\..*\\.url$",
    ]);
    for (const record of submodules.stdout.split("\0")) {
      const split = record.indexOf("\n");
      if (split >= 0) candidates.push(record.slice(split + 1));
    }
  }
  for (const record of config.stdout.split("\0")) {
    const split = record.indexOf("\n");
    if (split < 0) continue;
    const key = record.slice(0, split);
    const value = record.slice(split + 1);
    if (key.startsWith("remote.")) candidates.push(value);
    if (key.startsWith("url.") && value && (push || key.endsWith(".insteadof")))
      aliases.set(value, key.slice(4, key.lastIndexOf(".")));
  }
  const rewrites = new Map<string, string>();
  const aliasKeys = [...aliases.keys()].sort((a, b) => b.length - a.length);
  for (const raw of candidates) {
    const alias = aliasKeys.find((key) => raw.startsWith(key));
    const resolved = alias ? aliases.get(alias) + raw.slice(alias.length) : raw;
    const repository = gitHubUrl.exec(raw)?.[1] ?? gitHubUrl.exec(resolved)?.[1];
    if (/^https?:\/\/[^/@]+@github\.com[:/]/iu.test(raw))
      return yield* new ProfileGitError({
        cause: "Use a GitHub remote without embedded credentials.",
      });
    if (!repository) continue;
    // At equal prefix lengths the user's earlier Git configuration wins.
    if (alias === raw || /[\r\n]/u.test(raw))
      return yield* new ProfileGitError({ cause: "Conflicting GitHub URL rewriting rules." });
    rewrites.set(raw, repository);
  }
  if (
    rewrites.size === 0 &&
    command !== "submodule" &&
    !candidates.some((arg) => /github\.com[:/]/iu.test(arg))
  )
    return args;
  const token = profile.login && rewrites.size ? yield* profile.token : undefined;
  const secret = `/${NodeCrypto.randomUUID()}`;
  const port = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<{ server: NodeHttp.Server; number: number }>((resolve, reject) => {
          const server = serve(secret, token, new Set(rewrites.values()), push);
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (!address || typeof address === "string") {
              server.close();
              reject();
            } else resolve({ server, number: address.port });
          });
        }),
      catch: (cause) => new ProfileGitError({ cause }),
    }),
    ({ server }) =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      }),
  );
  const origin = `http://127.0.0.1:${port.number}`;
  return [
    "-c",
    `http.${origin}/.proxy=`,
    "-c",
    `http.${origin}/.extraHeader=`,
    "-c",
    `http.${origin}/.followRedirects=false`,
    "-c",
    `credential.${origin}/.helper=`,
    ...Array.from(rewrites).flatMap(([raw, repository]) => [
      "-c",
      `url.${origin}${secret}/${repository}.insteadOf=${raw}`,
      ...(push ? ["-c", `url.${origin}${secret}/${repository}.pushInsteadOf=${raw}`] : []),
    ]),
    ...githubPrefixes.flatMap((prefix) => ["-c", `url.${origin}${secret}/.insteadOf=${prefix}`]),
    ...args,
  ];
});
