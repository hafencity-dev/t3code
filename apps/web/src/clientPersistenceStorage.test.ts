import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function getTestWindow(): Window & typeof globalThis {
  const localStorage = createLocalStorageStub();
  const testWindow = {
    localStorage,
  } as Window & typeof globalThis;
  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("localStorage", localStorage);
  return testWindow;
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("clientPersistenceStorage", () => {
  it("isolates named profiles and locked tabs while preserving original settings and drafts", async () => {
    const browser = getTestWindow();
    const session = createLocalStorageStub();
    Object.defineProperty(browser, "sessionStorage", { value: session });
    browser.localStorage.setItem("2code:profile-hosts:v1", JSON.stringify(["studio"]));
    const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
    let device = { ...DEFAULT_CLIENT_SETTINGS, language: "de", voiceMicrophone: "original" };
    const open = async (id?: string) => {
      vi.resetModules();
      if (id) session.setItem("2code:profile-hints:v1", JSON.stringify({ studio: id }));
      else session.clear();
      const { profilePersistence } = await import("./lib/localProfileSettings");
      const { profileStorageKey } = await import("./lib/localProfileStorage");
      const settings = profilePersistence({
        getClientSettings: async () => device,
        setClientSettings: async (value) => {
          device = value;
        },
      });
      return { settings, drafts: profileStorageKey("drafts") };
    };
    const one = await open("one");
    const personal = await one.settings.getClientSettings();
    expect(personal).toMatchObject({ language: "de", voiceMicrophone: "" });
    await one.settings.setClientSettings({
      ...DEFAULT_CLIENT_SETTINGS,
      language: "de",
      voiceMicrophone: "private",
    });
    const two = await open("two");
    const locked = await open();
    expect(two.drafts).not.toBe(one.drafts);
    expect(locked.drafts).not.toBe(one.drafts);
    expect((await locked.settings.getClientSettings())?.voiceMicrophone).toBe("");
    expect((await (await open("one")).settings.getClientSettings())?.voiceMicrophone).toBe(
      "private",
    );
    const original = await open("legacy");
    expect(original.drafts).toBe("drafts");
    expect((await original.settings.getClientSettings())?.voiceMicrophone).toBe("original");
  });

  it.each(['{"wordWrap":"invalid"}'])(
    "does not treat invalid saved settings as absent: %s",
    async (value) => {
      const testWindow = getTestWindow();
      testWindow.localStorage.setItem("t3code:client-settings:v1", value);
      const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

      expect(() => readBrowserClientSettings()).toThrow(
        expect.objectContaining({
          _tag: "LocalStorageOperationError",
          operation: "decode",
          storageKey: "t3code:client-settings:v1",
        }),
      );
      expect(testWindow.localStorage.getItem("t3code:client-settings:v1")).toBe(value);
    },
  );
});
