import { createLocalProfileStorage } from "@t3tools/client-runtime/state/local-profile-storage";
import { t3Platform, randomUUID } from "./native.ts";

const KEY = "2code.local-profiles.v1";
export const localProfiles = createLocalProfileStorage({
  read: () => t3Platform().getSecureItem(KEY),
  write: (value) => t3Platform().setSecureItem(KEY, value),
  uuid: () => randomUUID(),
});
