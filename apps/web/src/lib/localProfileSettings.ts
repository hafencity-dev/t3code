import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
} from "@t3tools/contracts/settings";
import type { LocalApi } from "@t3tools/contracts/ipc";
import * as Equal from "effect/Equal";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { profileStorageKey } from "./localProfileStorage";

const original = "t3code:client-settings:v1";
export const profileClientSettingsKey = profileStorageKey(original);

// Electron reads these directly in the main process for native menus, capture
// shortcuts and quit handling. The first-run gate also belongs to this install.
function deviceSettings(settings: ClientSettings) {
  return {
    language: settings.language,
    confirmQuit: settings.confirmQuit,
    onboardingCompletedAt: settings.onboardingCompletedAt,
    browserRecordingShowKeyPresses: settings.browserRecordingShowKeyPresses,
    browserRecordingShowMousePresses: settings.browserRecordingShowMousePresses,
    snapShotEnabled: settings.snapShotEnabled,
    snapShotIncludeAccessibility: settings.snapShotIncludeAccessibility,
    snapShotShortcut: settings.snapShotShortcut,
    snapShotPlaySound: settings.snapShotPlaySound,
    snapShotSound: settings.snapShotSound,
    snapShotFlash: settings.snapShotFlash,
    snapShotAnimations: settings.snapShotAnimations,
  };
}

export function profilePersistence(base: LocalApi["persistence"]): LocalApi["persistence"] {
  if (profileClientSettingsKey === original) return base;
  return {
    getClientSettings: async () => {
      const device = (await base.getClientSettings()) ?? DEFAULT_CLIENT_SETTINGS;
      const saved = getLocalStorageItem(profileClientSettingsKey, ClientSettingsSchema);
      return { ...(saved ?? DEFAULT_CLIENT_SETTINGS), ...deviceSettings(device) };
    },
    setClientSettings: async (settings) => {
      const device = (await base.getClientSettings()) ?? DEFAULT_CLIENT_SETTINGS;
      const shared = deviceSettings(settings);
      if (!Equal.equals(shared, deviceSettings(device))) {
        await base.setClientSettings({ ...device, ...shared });
      }
      setLocalStorageItem(profileClientSettingsKey, settings, ClientSettingsSchema);
    },
  };
}
