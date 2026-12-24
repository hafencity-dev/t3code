import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createLocalProfilesEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:local-profiles:list",
    tag: WS_METHODS.localProfilesList,
    idleTtlMs: 0,
  });
  const onSuccess = (
    { environmentId }: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => registry.refresh(list({ environmentId, input: {} })));
  return {
    list,
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:local-profiles:create",
      tag: WS_METHODS.localProfilesCreate,
      onSuccess,
    }),
    unlock: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:local-profiles:unlock",
      tag: WS_METHODS.localProfilesUnlock,
      onSuccess,
    }),
    lock: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:local-profiles:lock",
      tag: WS_METHODS.localProfilesLock,
      onSuccess,
    }),
    changePassword: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:local-profiles:change-password",
      tag: WS_METHODS.localProfilesChangePassword,
      onSuccess,
    }),
    assignGitHub: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:local-profiles:assign-github",
      tag: WS_METHODS.localProfilesAssignGitHub,
      onSuccess,
    }),
  };
}
