// oxlint-disable effecttsgo/node-builtin-import -- Scrypt, constant-time comparison and durable private files at the native registry boundary.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  LocalProfileError,
  type LocalProfileCreateInput,
  type LocalProfileChangePasswordInput,
  type LocalProfileAssignGitHubInput,
  type LocalProfileUnlockInput,
  type LocalProfilesSnapshot,
} from "@t3tools/contracts/localProfiles";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { ServerSecretStore } from "../../auth/ServerSecretStore.ts";

import { bindGitHub, prepareProfileHome, profileHome } from "./ProfileHome.ts";

type Secrets = Pick<
  ServerSecretStore["Service"],
  "create" | "get" | "remove" | "fileForProfileCommand"
>;
const uuid = Schema.String.check(Schema.isUUID(4));
const login = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/u));
const Entry = Schema.Struct({
  id: uuid,
  name: Schema.NonEmptyString,
  salt: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)),
  hash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  github: Schema.optionalKey(Schema.Struct({ login, key: uuid })),
});
type Entry = typeof Entry.Type;
const Grant = Schema.Struct({
  device: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  profile: Schema.Union([uuid, Schema.Literal("legacy")]),
});
const deviceDigest = (key: string) => NodeCrypto.createHash("sha256").update(key).digest("hex");
const fileSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    profiles: Schema.Array(Entry).check(Schema.isMinLength(1)),
    grants: Schema.optionalKey(Schema.Array(Grant)),
  }),
);
const encodeProfiles = Schema.encodeSync(fileSchema);
const error = (message: string) => new LocalProfileError({ message });
const isProfileError = Schema.is(LocalProfileError);
const storageError = () => error("Could not save local profiles.");
const invalidPassword = () => error("The profile or password is incorrect.");
const secretName = (key: string) => `local-profile-github-${key}`;

const derive = (password: Redacted.Redacted<string>, salt: string) =>
  Effect.tryPromise({
    try: () =>
      new Promise<Buffer>((resolve, reject) => {
        NodeCrypto.scrypt(
          Redacted.value(password),
          Buffer.from(salt, "hex"),
          32,
          { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
          (cause, key) => (cause ? reject(cause) : resolve(key)),
        );
      }),
    catch: () => error("Could not verify the profile password."),
  });
const credentials = Effect.fn("LocalProfiles.credentials")(function* (
  password: Redacted.Redacted<string>,
) {
  const raw = Redacted.value(password);
  if (!raw.trim() || raw.length < 8 || raw.length > 1024)
    return yield* error("Use a password of 8 to 1024 characters.");
  const salt = NodeCrypto.randomBytes(16).toString("hex");
  return { salt, hash: (yield* derive(password, salt)).toString("hex") };
});

const verifyGitHub = (token: Redacted.Redacted<string>) =>
  HttpClient.execute(
    HttpClientRequest.get("https://api.github.com/user").pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.setHeader("User-Agent", "2code"),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ login }))),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.interruptible,
    Effect.timeout("10 seconds"),
    Effect.mapError(() => error("Could not verify the GitHub token.")),
  );

async function openRegistry(directory: string, secrets: Secrets) {
  const path = NodePath.join(directory, "profiles.json");
  let entries: readonly Entry[] = [];
  const grants = new Map<string, string>();
  try {
    const file = Schema.decodeSync(fileSchema)(await NodeFSP.readFile(path, "utf8"));
    entries = file.profiles;
    for (const { device, profile } of file.grants ?? []) {
      if (profile === "legacy" || entries.some(({ id }) => id === profile))
        grants.set(device, profile);
    }
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT"))
      throw error("Could not load local profiles.");
  }
  const fileWrites = Semaphore.makeUnsafe(1);
  const listeners = new Set<() => void>();
  const failures = new Map<string, { count: number; retryAt: number }>();
  const pending = new Map<string, { cancelled: boolean }>();
  const writes = Semaphore.makeUnsafe(1);
  const enabled = () => entries.length > 0;
  const selected = (device: string) => (enabled() ? (grants.get(device) ?? null) : "legacy");
  const selection = (key: string) => {
    const device = deviceDigest(key);
    return () => selected(device);
  };
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const snapshot = (device: string): LocalProfilesSnapshot => ({
    enabled: enabled(),
    activeId: selected(device),
    profiles: entries.map(({ id, name, github }) => ({
      id,
      name,
      ...(github ? { githubLogin: github.login } : {}),
    })),
  });

  // Keep the file lock separate from password and GitHub verification so Lock can cancel either.
  const persist = (
    device: string,
    update?: { id: string; entry?: Entry; revokeOthers?: boolean; ticket: { cancelled: boolean } },
  ) =>
    Effect.tryPromise({
      try: async () => {
        if (update?.ticket.cancelled) throw error("Profile was locked.");
        const entry = update?.entry;
        const profiles = !entry
          ? entries
          : entries.some(({ id }) => id === entry.id)
            ? entries.map((old) => (old.id === entry.id ? entry : old))
            : [...entries, entry];
        if (profiles.length === 0) return;
        const next = new Map(grants);
        if (update?.revokeOthers) {
          for (const [other, id] of next) if (id === update.id) next.delete(other);
        }
        if (update) next.set(device, update.id);
        else next.delete(device);
        const data = encodeProfiles({
          version: 1,
          profiles,
          grants: Array.from(next, ([device, profile]) => ({ device, profile })),
        });
        await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
        const temporary = `${path}.${NodeCrypto.randomUUID()}.tmp`;
        try {
          await NodeFSP.writeFile(temporary, data, { mode: 0o600, flag: "wx", flush: true });
          await NodeFSP.rename(temporary, path);
          entries = profiles;
          // A lock may have removed another device while the rename was in flight.
          if (update?.revokeOthers) {
            for (const [other, id] of grants) if (id === update.id) grants.delete(other);
          }
          if (update && !update.ticket.cancelled) grants.set(device, update.id);
        } finally {
          await NodeFSP.rm(temporary, { force: true }).catch(() => undefined);
        }
      },
      catch: (cause) => (isProfileError(cause) ? cause : storageError()),
    }).pipe(fileWrites.withPermits(1));

  const verify = Effect.fn("LocalProfiles.verify")(function* (
    id: string | null,
    password: Redacted.Redacted<string>,
  ) {
    const entry = entries.find((candidate) => candidate.id === id);
    if (!entry || Redacted.value(password).length > 1024) return yield* invalidPassword();
    const prior = failures.get(entry.id);
    if (prior && prior.retryAt > (yield* Clock.currentTimeMillis))
      return yield* error("Too many attempts. Try again later.");
    const key = yield* derive(password, entry.salt);
    if (!NodeCrypto.timingSafeEqual(key, Buffer.from(entry.hash, "hex"))) {
      const count = (prior?.count ?? 0) + 1;
      const delay = count < 5 ? 0 : Math.min(300_000, 30_000 * 2 ** (count - 5));
      failures.set(entry.id, { count, retryAt: (yield* Clock.currentTimeMillis) + delay });
      return yield* invalidPassword();
    }
    failures.delete(entry.id);
    return entry;
  });

  const homes = new Map<string, ReturnType<typeof profileHome>>();
  const refreshBinding = Effect.fn("LocalProfiles.refreshBinding")(function* (
    id: string,
    paths = homes.get(id),
  ) {
    if (!paths) return;
    const link = entries.find((entry) => entry.id === id)?.github;
    const credential =
      link && secrets.fileForProfileCommand
        ? yield* secrets
            .fileForProfileCommand(secretName(link.key))
            .pipe(Effect.mapError(storageError))
        : undefined;
    yield* Effect.tryPromise({
      try: () => bindGitHub(paths, link?.login, credential),
      catch: storageError,
    });
  });
  const workspace = Effect.fn("LocalProfiles.workspace")(function* (
    id: string,
    gh: string | null,
    hostHome: string,
  ) {
    if (id !== "legacy" && !entries.some((entry) => entry.id === id))
      return yield* invalidPassword();
    const existing = homes.get(id);
    if (existing) return existing;
    const paths = profileHome(directory, id);
    yield* Effect.tryPromise({
      try: () => prepareProfileHome(paths, gh, hostHome),
      catch: storageError,
    });
    return yield* Effect.gen(function* () {
      yield* refreshBinding(id, paths);
      homes.set(id, paths);
      return paths;
    }).pipe(writes.withPermits(1));
  });

  const handlers = (key: string) => {
    const device = deviceDigest(key);
    const list = () => snapshot(device);
    // Serialize the file replacements and cap concurrent scrypt memory. A lock must
    // take effect immediately, even while a previous unlock is waiting for its hash.
    const mutate = (
      operation: (
        check: Effect.Effect<void, LocalProfileError>,
        save: (
          id: string,
          entry?: Entry,
          revokeOthers?: boolean,
        ) => Effect.Effect<void, LocalProfileError>,
      ) => Effect.Effect<void, LocalProfileError>,
    ) =>
      Effect.suspend(() => {
        if (pending.has(device) || pending.size >= 16)
          return Effect.fail(error("Try again in a moment."));
        const ticket = { cancelled: false };
        pending.set(device, ticket);
        const check = Effect.suspend(() =>
          ticket.cancelled ? Effect.fail(error("Profile was locked.")) : Effect.void,
        );
        return Effect.gen(function* () {
          yield* check;
          yield* operation(check, (id, entry, revokeOthers = false) =>
            persist(device, { id, ...(entry ? { entry } : {}), revokeOthers, ticket }),
          );
          notify();
          yield* check;
          return list();
        }).pipe(
          Effect.uninterruptible,
          writes.withPermits(1),
          Effect.ensuring(Effect.sync(() => pending.delete(device))),
        );
      });
    const revoke = (id: string) => {
      const ticket = pending.get(id);
      if (ticket) ticket.cancelled = true;
      grants.delete(id);
    };
    return {
      [WS_METHODS.localProfilesList]: () => Effect.sync(list),
      [WS_METHODS.localProfilesLock]: () =>
        Effect.suspend(() => {
          revoke(device);
          notify();
          return persist(device).pipe(Effect.map(list));
        }).pipe(Effect.uninterruptible),
      [WS_METHODS.localProfilesCreate]: (input: LocalProfileCreateInput) =>
        mutate((check, save) =>
          Effect.gen(function* () {
            const name = input.name.normalize("NFKC").trim();
            if (!name || name.length > 64 || /\p{Cc}/u.test(name))
              return yield* error("Choose a profile name of 1 to 64 characters.");
            if (
              ["legacy", "altbestand"].includes(name.toLowerCase()) ||
              entries.some((entry) => entry.name.toLowerCase() === name.toLowerCase())
            )
              return yield* error("That profile name is already in use.");
            const entry = {
              id: NodeCrypto.randomUUID(),
              name,
              ...(yield* credentials(input.password)),
            };
            yield* check;
            yield* save(entry.id, entry);
          }),
        ),
      [WS_METHODS.localProfilesUnlock]: (input: LocalProfileUnlockInput) =>
        mutate((check, save) =>
          Effect.gen(function* () {
            if (input.id === "legacy") return yield* save("legacy");
            const entry = yield* verify(input.id, input.password);
            yield* check;
            yield* save(entry.id);
          }),
        ),
      [WS_METHODS.localProfilesChangePassword]: (input: LocalProfileChangePasswordInput) =>
        mutate((check, save) =>
          Effect.gen(function* () {
            if (selected(device) !== input.id) return yield* invalidPassword();
            const entry = yield* verify(input.id, input.password);
            const updated = { ...entry, ...(yield* credentials(input.newPassword)) };
            yield* check;
            yield* save(entry.id, updated, true);
          }),
        ),
      [WS_METHODS.localProfilesAssignGitHub]: (input: LocalProfileAssignGitHubInput) =>
        mutate((check, save) =>
          Effect.gen(function* () {
            const entry = yield* verify(selected(device), input.password);
            yield* check;
            const token = Redacted.value(input.token).trim();
            const { github: previous, ...profile } = entry;
            let updated: Entry = profile;
            if (token) {
              const verified = yield* verifyGitHub(Redacted.make(token));
              const key = NodeCrypto.randomUUID();
              yield* check;
              yield* secrets
                .create(secretName(key), new TextEncoder().encode(token))
                .pipe(Effect.mapError(storageError));
              updated = { ...profile, github: { login: verified.login, key } };
            }
            const replacement = updated.github;
            yield* check.pipe(
              Effect.andThen(save(entry.id, updated)),
              Effect.onError(() =>
                replacement
                  ? secrets.remove(secretName(replacement.key)).pipe(Effect.ignore)
                  : Effect.void,
              ),
            );
            if (previous) yield* secrets.remove(secretName(previous.key)).pipe(Effect.ignore);
            yield* refreshBinding(entry.id).pipe(
              Effect.onError(() =>
                Effect.sync(() => {
                  homes.delete(entry.id);
                  notify();
                }),
              ),
            );
          }),
        ),
    };
  };
  const github = (profileId: string) => entries.find(({ id }) => id === profileId)?.github;
  return {
    enabled,
    workspace,
    current: (key: string) => selection(key)(),
    selection,
    handlers,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    githubRevision: (profileId: string) => github(profileId)?.key,
    githubLogin: (profileId: string) => github(profileId)?.login,
    githubToken: Effect.fn("LocalProfiles.githubToken")(function* (profileId: string) {
      const reference = github(profileId);
      if (!reference) return undefined;
      const value = yield* secrets
        .get(secretName(reference.key))
        .pipe(Effect.orElseSucceed(() => Option.none()));
      return Option.isSome(value) && reference.key === github(profileId)?.key
        ? Redacted.make(new TextDecoder().decode(value.value))
        : undefined;
    }),
  };
}

export type LocalProfiles = Awaited<ReturnType<typeof openRegistry>>;
const registries = new Map<string, Promise<LocalProfiles>>();
export function makeLocalProfiles(stateDir: string, secrets: Secrets): Promise<LocalProfiles> {
  const directory = NodePath.resolve(stateDir, "fork", "local-profiles");
  const existing = registries.get(directory);
  if (existing) return existing;
  const pending = openRegistry(directory, secrets).catch((cause) => {
    registries.delete(directory);
    throw cause;
  });
  registries.set(directory, pending);
  return pending;
}
