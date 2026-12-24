import { ProviderAccountError } from "@t3tools/contracts/providerAccounts";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { ProviderAccountLoginError } from "./ProviderAccountLogin.ts";

/** Bridge the existing, owner-scoped Google sign-in to the switcher's cancellable RPC stream. */
export const signInAntigravityAccount = Effect.fn("providerAccounts.signInGoogle")(function* (
  auth: ProviderAuthController,
  instanceId: ProviderInstanceId,
  owner: string,
  prompt: (url: string, respond: (code: string) => Promise<void>) => void,
  stopSessions: Effect.Effect<void, ProviderSetupError>,
) {
  const started = yield* Effect.acquireRelease(auth.start(owner, stopSessions), (state) =>
    state.flowId ? auth.cancel(owner, state.flowId).pipe(Effect.ignore) : Effect.void,
  );
  const flowId = started.flowId;
  if (!flowId) return yield* new ProviderAccountError({ message: "Google sign-in did not start." });
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const finished = yield* auth.subscribe(owner).pipe(
    Stream.filter((state) => state.flowId === flowId),
    Stream.tap((state) =>
      Effect.sync(() => {
        if (state.phase !== "waiting" || !state.authorizationUrl || !state.interaction) return;
        const interaction = state.interaction;
        prompt(state.authorizationUrl, async (code) => {
          if (interaction.type !== "credentials" || !auth.respond)
            throw new ProviderAccountLoginError("Google sign-in is not waiting for a code.");
          await run(
            auth.respond(owner, {
              instanceId,
              flowId,
              interactionId: interaction.id,
              response: { type: "credentials", values: { code } },
            }),
          );
        });
      }),
    ),
    Stream.filter((state) => ["succeeded", "failed", "cancelled"].includes(state.phase)),
    Stream.runHead,
  );
  if (Option.isNone(finished) || finished.value.phase !== "succeeded")
    return yield* new ProviderAccountError({
      message: Option.getOrUndefined(finished)?.message ?? "Google sign-in did not complete.",
    });
});
