import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { createLocalProfileStorage } from "./localProfileStorage.ts";

it("keeps private drafts separate from original chats, other hosts and a locked session", () => {
  let saved: string | null = null;
  let index = 0;
  const start = () =>
    createLocalProfileStorage({
      read: () => saved,
      write: (value) => {
        saved = value;
      },
      uuid: () => `scope-${++index}`,
    });
  const primary = EnvironmentId.make("studio");
  const other = EnvironmentId.make("laptop");
  const original = start();
  original.select(primary, "maria");
  const first = start();
  expect(first.reconcile(new Map()).pending).toBe(true);
  expect(first.key("drafts")).not.toBe("drafts");
  first.select(other, "maria");
  const both = start();
  expect(both.key("drafts")).not.toBe(first.key("drafts"));
  const locked = both.reconcile(
    new Map([
      [primary, { enabled: true, activeId: null }],
      [other, { enabled: true, activeId: "legacy" }],
    ]),
  );
  expect(locked.changed).toBe(true);
  locked.save();
  const afterLock = start();
  expect(afterLock.key("drafts")).not.toBe(first.key("drafts"));
  expect(afterLock.key("drafts")).not.toBe("drafts");
  afterLock.select(primary, "legacy");
  const legacy = start();
  expect(legacy.key("drafts")).toBe("drafts");
  legacy.select(primary, "maria");
  expect(start().key("drafts")).toBe(first.key("drafts"));
  expect(original.key("drafts")).toBe("drafts");
});
