// fork: managed Google profiles belong to the default Antigravity provider.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { antigravityAccountRoot, isManagedAntigravityHome } from "./AntigravityAccountHome.ts";

export const antigravityAccountHistoryProfiles = Effect.fn("antigravityAccountHistoryProfiles")(
  function* (stateDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = yield* fs.realPath(stateDir);
    const root = antigravityAccountRoot(state);
    const names = yield* fs.readDirectory(root);
    const profiles: string[] = [];
    for (const name of names.toSorted()) {
      const profile = path.join(root, name);
      if (!isManagedAntigravityHome(state, profile)) continue;
      const data = path.join(profile, "antigravity-acp");
      if ((yield* fs.realPath(data).pipe(Effect.orElseSucceed(() => ""))) === data) {
        profiles.push(profile);
      }
    }
    return profiles;
  },
  Effect.orElseSucceed((): string[] => []),
);
