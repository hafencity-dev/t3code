// fork: provider accounts
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  ProviderAccountsListInput,
  ProviderAccountsAutoSwitchEventsInput,
  ProviderAccountsSnapshot,
  ProviderAccountsRefreshUsageInput,
  ProviderAccountsStartLoginInput,
  ProviderAccountsSubmitLoginCodeInput,
  ProviderAccountsCancelLoginInput,
  ProviderAccountsSwitchInput,
  ProviderAccountsRenameInput,
  ProviderAccountsRemoveInput,
  ProviderAccountsSetAutoSwitchInput,
  ProviderAccountsSetWindowPrimerInput,
  ProviderAccountsActivityInput,
  ProviderAccountsSetAutoSwitchExcludedInput,
} from "@t3tools/contracts/providerAccounts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { ProviderAccountsService } from "./ProviderAccountsService.ts";

export function makeProviderAccountsRpcHandlers(deps: {
  readonly providerAccounts: ProviderAccountsService["Service"];
  readonly currentSessionId: string;
}) {
  const { providerAccounts: service, currentSessionId: owner } = deps;
  const compatibleSnapshot =
    (input: ProviderAccountsListInput) => (snapshot: ProviderAccountsSnapshot) =>
      input.includeAntigravity
        ? snapshot
        : { groups: snapshot.groups.filter((group) => group.driver !== "antigravity") };
  return {
    [WS_METHODS.providerAccountsSetAutoSwitch]: (input: ProviderAccountsSetAutoSwitchInput) =>
      service.setAutoSwitch(input).pipe(Effect.map(compatibleSnapshot(input))),
    [WS_METHODS.providerAccountsSetWindowPrimer]: (input: ProviderAccountsSetWindowPrimerInput) =>
      service.setWindowPrimer(input).pipe(Effect.map(compatibleSnapshot(input))),
    [WS_METHODS.providerAccountsAutoSwitchEvents]: (input: ProviderAccountsAutoSwitchEventsInput) =>
      input.includeAntigravity
        ? service.autoSwitchEvents
        : service.autoSwitchEvents.pipe(Stream.filter((event) => event.driver !== "antigravity")),
    [WS_METHODS.providerAccountsList]: (input: ProviderAccountsListInput) =>
      service.list().pipe(Effect.map(compatibleSnapshot(input))),
    [WS_METHODS.providerAccountsRefreshUsage]: (input: ProviderAccountsRefreshUsageInput) =>
      service.refreshUsage(input).pipe(Effect.map(compatibleSnapshot(input))),
    [WS_METHODS.providerAccountsStartLogin]: (input: ProviderAccountsStartLoginInput) =>
      service.startLogin(owner, input),
    [WS_METHODS.providerAccountsSubmitLoginCode]: (input: ProviderAccountsSubmitLoginCodeInput) =>
      service.submitLoginCode(owner, input),
    [WS_METHODS.providerAccountsCancelLogin]: (input: ProviderAccountsCancelLoginInput) =>
      service.cancelLogin(owner, input),
    [WS_METHODS.providerAccountsSwitch]: (input: ProviderAccountsSwitchInput) =>
      service.switchAccount(input).pipe(Effect.map(compatibleSnapshot(input))),
    [WS_METHODS.providerAccountsRename]: (input: ProviderAccountsRenameInput) =>
      service.rename(input).pipe(Effect.map(compatibleSnapshot(input))),
    [WS_METHODS.providerAccountsRemove]: (input: ProviderAccountsRemoveInput) =>
      service.remove(input).pipe(Effect.map(compatibleSnapshot(input))),
    [WS_METHODS.providerAccountsActivity]: (input: ProviderAccountsActivityInput) =>
      service.activity({ ...input, includeAntigravity: input.includeAntigravity === true }),
    [WS_METHODS.providerAccountsSetAutoSwitchExcluded]: (
      input: ProviderAccountsSetAutoSwitchExcludedInput,
    ) => service.setAutoSwitchExcluded(input).pipe(Effect.map(compatibleSnapshot(input))),
  };
}
