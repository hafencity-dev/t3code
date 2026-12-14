import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";

// Several provider caches key by repo or PR alone. A socket must never inherit
// their contents (or in-flight reads) across a profile or credential change.
const fresh = Symbol("2code/connectionCaches");
type Renewable<A> = A & {
  [fresh]?: (overrides: Context.Context<never>) => Effect.Effect<A, never, Scope.Scope>;
};

export const connectionCaches = Effect.fn("Profile.connectionCaches")(function* <
  A extends object,
  R,
>(make: Effect.Effect<A, never, R>) {
  const services = yield* Effect.context<R>();
  const instance: Renewable<A> = yield* make;
  instance[fresh] = Effect.fn("Profile.fresh")(function* (overrides: Context.Context<never>) {
    const scope = yield* Effect.scope;
    const context = Context.add(Context.merge(services, overrides), Scope.Scope, scope);
    return yield* Effect.provide(make, context);
  });
  return instance;
});

export function forConnection<A extends object>(
  instance: Renewable<A>,
  enabled: boolean,
  overrides: Context.Context<never> = Context.empty(),
) {
  return enabled && instance[fresh] ? instance[fresh](overrides) : Effect.succeed(instance);
}
