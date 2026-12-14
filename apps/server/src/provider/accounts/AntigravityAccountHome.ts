// oxlint-disable effecttsgo/node-builtin-import -- Account paths are validated at the native filesystem boundary.
import * as NodePath from "node:path";

export const antigravityAccountRoot = (stateDir: string) =>
  NodePath.resolve(stateDir, "fork", "provider-accounts", "antigravity");

export function isManagedAntigravityHome(stateDir: string, value: string) {
  return (
    NodePath.dirname(value) === antigravityAccountRoot(stateDir) &&
    /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(NodePath.basename(value))
  );
}

export const antigravityAccountContinuationKey = (base: string, profile?: string) =>
  profile ? `${base}:profile:${NodePath.basename(profile)}` : base;
