import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";

export interface ProfileGitHub {
  readonly id: string;
  readonly login: string | undefined;
  readonly token: Effect.Effect<Redacted.Redacted<string> | undefined>;
}

// Only an unprofiled host may consult machine-wide credentials.
export const Identity = Context.Reference<ProfileGitHub | null>("2code/ProfileGitHub", {
  defaultValue: () => null,
});

export const HostEnabled = Context.Reference<() => boolean>("2code/ProfileGitHubHostEnabled", {
  defaultValue: () => () => false,
});
const unavailable: ProfileGitHub = {
  id: "locked",
  login: undefined,
  token: Effect.undefined,
};
export const Current = Effect.gen(function* () {
  const identity = yield* Identity;
  return identity ?? ((yield* HostEnabled)() ? unavailable : null);
});
