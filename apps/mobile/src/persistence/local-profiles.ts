import { createLocalProfileStorage } from "@t3tools/client-runtime/state/local-profile-storage";

const KEY = "2code.local-profiles.v1";

// Metro evaluates the cache file names before asynchronous storage is available.
function secureStore() {
  return require("expo-secure-store") as typeof import("expo-secure-store");
}

export const localProfiles = createLocalProfileStorage({
  read: () => secureStore().getItem(KEY),
  write: (value) =>
    secureStore().setItem(KEY, value, {
      keychainAccessible: secureStore().WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    }),
  uuid: () => (require("expo-crypto") as typeof import("expo-crypto")).randomUUID(),
});
