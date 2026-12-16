import { describe, expect, it, vi } from "vitest";

import { createLogger } from "../log";
import { OwnTabs } from "./own-tabs";
import { TabOpener, type TabOpenerDeps } from "./tab-opener";

const url = "https://a.test/";
function setup(
  current: { url?: string; pendingUrl?: string } | null = {
    url: "about:blank",
  },
) {
  const own = new OwnTabs(createLogger());
  const tabs = {
    get: async (id: number) => {
      if (id === 10)
        return { active: false, index: 3, windowId: 9, pinned: true };
      if (!current) throw new Error("No tab with id: 42.");
      return current;
    },
    create: vi.fn(async (props: object) => {
      if (__OWL__ && "index" in props)
        throw new Error(
          "Owl extension-created tabs cannot set an explicit index.",
        );
      if (__OWL__ && "active" in props && !props.active)
        throw new Error("Owl extension-created tabs must be active.");
      own.blankCommittedIn(42);
      return { id: 42 };
    }),
    update: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  };
  const assign = vi.fn(async () => 1);
  const clear = vi.fn(async () => {});
  const opener = new TabOpener({
    b: { tabs },
    ready: async () => {},
    containers: { resolve: () => ({ id: "work" }) },
    own,
    assign,
    restore: { clear },
    prepareNavigation: async () => {},
  } as unknown as TabOpenerDeps);
  return { opener, tabs, assign, clear };
}

describe("replacement tab placement", () => {
  it.each(["work", null])(
    "places a fresh tab before navigating (container %s)",
    async (target) => {
      const { opener, tabs, assign, clear } = setup();
      expect(await opener.replaceTab(10, target, url)).toBe(42);
      expect(tabs.create).toHaveBeenCalledExactlyOnceWith({
        active: __OWL__,
        windowId: 9,
        pinned: true,
        url: "about:blank",
        ...(__OWL__ ? {} : { index: 3 }),
      });
      if (target) expect(assign).toHaveBeenCalledWith(42, target);
      else expect(clear).toHaveBeenCalledWith(42);
      expect(target ? assign : clear).toHaveBeenCalledBefore(tabs.update);
      expect(tabs.update).toHaveBeenCalledExactlyOnceWith(42, { url });
    },
  );

  it.each([false, true])(
    "opens a container tab with active=%s",
    async (active) => {
      const { opener, tabs, assign } = setup();
      await opener.openInContainer(url, "work", { active, windowId: 9 });
      expect(tabs.create).toHaveBeenCalledExactlyOnceWith({
        active: __OWL__ || active,
        windowId: 9,
        url: "about:blank",
      });
      expect(assign).toHaveBeenCalledBefore(tabs.update);
    },
  );

  it("removes only the blank replacement and never navigates if assignment fails", async () => {
    const { opener, tabs, assign } = setup();
    assign.mockRejectedValueOnce(new Error("assignment failed"));
    await expect(opener.replaceTab(10, "work", url)).rejects.toThrow(
      "assignment failed",
    );
    expect(tabs.remove).toHaveBeenCalledExactlyOnceWith(42);
    expect(tabs.update).not.toHaveBeenCalled();
  });

  it.each([{ url }, { url: "about:blank", pendingUrl: url }, {}, null])(
    "preserves a changed or unavailable replacement on failure (%j)",
    async (current) => {
      const { opener, tabs, assign } = setup(current);
      assign.mockRejectedValueOnce(new Error("assignment failed"));
      await expect(opener.replaceTab(10, "work", url)).rejects.toThrow(
        "assignment failed",
      );
      expect(tabs.remove).not.toHaveBeenCalled();
      expect(tabs.update).not.toHaveBeenCalled();
    },
  );

  it.runIf(__OWL__).each(["work", null])(
    "does not overwrite pending navigation after preparation (%s)",
    async (target) => {
      const { opener, tabs } = setup({ url: "about:blank", pendingUrl: url });
      await expect(opener.replaceTab(10, target, url)).rejects.toThrow("blank");
      expect(tabs.update).not.toHaveBeenCalled();
      expect(tabs.remove).not.toHaveBeenCalled();
    },
  );
});
