import { describe, expect, it, vi } from "vitest";

import { createExtrasApi } from "./extras-api";

vi.mock("wxt/browser", () => ({ browser: {} }));

describe("popup tab cleanup", () => {
  const url = __OWL__ ? "about:blank" : "chrome://newtab/";
  it.each([
    ["unchanged", { url }, 1],
    ["navigated", { url: "https://a.test/" }, 0],
    ["navigating", { url, pendingUrl: "https://a.test/" }, 0],
    ["unknown URL", {}, 0],
    ["missing", null, 0],
  ] as const)(
    "handles tab state %s after assignment fails",
    async (_, after, count) => {
      let current: typeof after | { url: string } = { url };
      const tabs = {
        create: async () => ({ id: 42 }),
        get: async () => {
          if (!current) throw new Error("No tab with id: 42.");
          return current;
        },
        remove: vi.fn(async () => {}),
      };
      const facet = {
        containers: { resolve: () => ({ id: "work" }) },
        trackPopupCreation: (creation: Promise<unknown>) => creation,
        assignTab: vi.fn(async () => {
          current = after;
          throw new Error("assignment failed");
        }),
        ownTabDone: vi.fn(),
      };
      type Args = Parameters<typeof createExtrasApi>;
      const api = createExtrasApi(
        facet as unknown as Args[0],
        {} as Args[1],
        { storage: { local: {} }, tabs } as unknown as Args[2],
      );
      await expect(api.newTabInContainer("work")).rejects.toThrow(
        "assignment failed",
      );
      expect(facet.assignTab).toHaveBeenCalledExactlyOnceWith(42, "work", {
        requireBlank: __OWL__,
      });
      expect(tabs.remove).toHaveBeenCalledTimes(count);
      if (count) expect(tabs.remove).toHaveBeenCalledWith(42);
      expect(facet.ownTabDone).toHaveBeenCalledWith(42);
    },
  );
});
