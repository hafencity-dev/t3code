import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import { EnvironmentAuthorizationError } from "./auth.ts";

export const LocalProfile = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  githubLogin: Schema.optionalKey(Schema.String),
});
export type LocalProfile = typeof LocalProfile.Type;
export const LocalProfilesSnapshot = Schema.Struct({
  enabled: Schema.Boolean,
  profiles: Schema.Array(LocalProfile),
  activeId: Schema.NullOr(Schema.String),
});
export type LocalProfilesSnapshot = typeof LocalProfilesSnapshot.Type;

export class LocalProfileError extends Schema.TaggedError<LocalProfileError>()(
  "LocalProfileError",
  { message: Schema.String },
) {}

const Password = Schema.RedactedFromValue(Schema.String);
const Create = Schema.Struct({ name: Schema.String, password: Password });
const Unlock = Schema.Struct({ id: Schema.String, password: Password });
const ChangePassword = Schema.Struct({ ...Unlock.fields, newPassword: Password });
const AssignGitHub = Schema.Struct({ token: Password, password: Password });
export type LocalProfileAssignGitHubInput = typeof AssignGitHub.Type;
export type LocalProfileCreateInput = typeof Create.Type;
export type LocalProfileUnlockInput = typeof Unlock.Type;
export type LocalProfileChangePasswordInput = typeof ChangePassword.Type;

export const LOCAL_PROFILES_METHODS = {
  localProfilesList: "localProfiles.list",
  localProfilesCreate: "localProfiles.create",
  localProfilesUnlock: "localProfiles.unlock",
  localProfilesLock: "localProfiles.lock",
  localProfilesChangePassword: "localProfiles.changePassword",
  localProfilesAssignGitHub: "localProfiles.assignGitHub",
} as const;

const result = {
  success: LocalProfilesSnapshot,
  error: Schema.Union([LocalProfileError, EnvironmentAuthorizationError]),
};
export const LOCAL_PROFILES_RPCS = [
  Rpc.make(LOCAL_PROFILES_METHODS.localProfilesList, { ...result, payload: Schema.Struct({}) }),
  Rpc.make(LOCAL_PROFILES_METHODS.localProfilesCreate, { ...result, payload: Create }),
  Rpc.make(LOCAL_PROFILES_METHODS.localProfilesUnlock, { ...result, payload: Unlock }),
  Rpc.make(LOCAL_PROFILES_METHODS.localProfilesLock, { ...result, payload: Schema.Struct({}) }),
  Rpc.make(LOCAL_PROFILES_METHODS.localProfilesChangePassword, {
    ...result,
    payload: ChangePassword,
  }),
  Rpc.make(LOCAL_PROFILES_METHODS.localProfilesAssignGitHub, { ...result, payload: AssignGitHub }),
] as const;
