import { describe, expect, it } from "vitest";

import type { DomainRule } from "../core";
import { SsoSessions } from "./sso-sessions";

const provider = (sso: DomainRule["sso"]): DomainRule => ({
  domain: "google.com",
  action: "always",
  containerId: "google",
  sso,
});

function setup(rule: DomainRule) {
  const tabs = new Map<number, string | null>();
  const cleared: string[] = [];
  const timers: Array<{ run: () => void; ms: number; live: boolean }> = [];
  let saved: string[] = [];
  const sso = new SsoSessions({
    rules: () => [rule],
    containerOf: (tabId) => tabs.get(tabId) ?? null,
    tabsOf: (container) =>
      [...tabs].filter(([, c]) => c === container).map(([id]) => id),
    clearSite: async (container, site) =>
      void cleared.push(`${container} ${site}`),
    loadDirty: async () => saved,
    saveDirty: async (keys) => void (saved = keys),
    setTimer: (run, ms) => {
      const timer = { run, ms, live: true };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => void ((timer as { live: boolean }).live = false),
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const fire = async () => {
    for (const t of timers) {
      if (!t.live) continue;
      t.live = false;
      t.run();
    }
    await flush();
  };
  return { sso, tabs, cleared, timers, fire, flush, saved: () => saved };
}

const login = "https://accounts.google.com/signin";
const shop = "https://shop.example/";

describe("SsoSessions", () => {
  it("clears a timed session once the last tab has left, and not while one is still there", async () => {
    const { sso, tabs, cleared, timers, fire, flush } = setup(provider("15s"));
    tabs.set(1, "shop");
    tabs.set(2, "shop");
    sso.committed(1, login);
    sso.committed(2, login);
    sso.committed(1, shop);
    await flush();
    expect(timers).toHaveLength(0); // tab 2 is still there
    sso.committed(2, shop);
    await flush();
    expect(timers.map((t) => t.ms)).toEqual([15_000]);
    await fire();
    expect(cleared).toEqual(["shop google.com"]);
  });

  it("a visit during the wait cancels the clearing", async () => {
    const { sso, tabs, cleared, fire, flush } = setup(provider("60s"));
    tabs.set(1, "shop");
    sso.committed(1, login);
    sso.committed(1, shop);
    await flush();
    sso.committed(1, login);
    await fire();
    expect(cleared).toEqual([]);
  });

  it("'tab': clears when the tab that visited it closes, not when it only leaves", async () => {
    const { sso, tabs, cleared, flush } = setup(provider("tab"));
    tabs.set(1, "shop");
    sso.committed(1, login);
    sso.committed(1, shop);
    await flush();
    expect(cleared).toEqual([]);
    tabs.delete(1);
    sso.closed(1);
    await flush();
    expect(cleared).toEqual(["shop google.com"]);
  });

  it("'container': clears when the container has no tab left", async () => {
    const { sso, tabs, cleared, flush } = setup(provider("container"));
    tabs.set(1, "shop");
    tabs.set(2, "shop");
    sso.committed(1, login);
    sso.committed(1, shop);
    sso.closed(1); // tab 1 is still listed as the tab closes
    tabs.delete(1);
    await flush();
    expect(cleared).toEqual([]); // tab 2 is there
    sso.closed(2);
    await flush();
    expect(cleared).toEqual(["shop google.com"]);
  });

  it("'keep' and the provider's own container are never cleared, and a plain tab is not noted", async () => {
    for (const rule of [provider("keep"), provider("15s")]) {
      const { sso, tabs, cleared, fire, flush } = setup(rule);
      tabs.set(1, rule.sso === "keep" ? "shop" : "google");
      tabs.set(2, null);
      sso.committed(1, login);
      sso.committed(2, login);
      sso.committed(1, shop);
      sso.committed(2, shop);
      sso.closed(1);
      sso.closed(2);
      await fire();
      await flush();
      expect(cleared).toEqual([]);
    }
  });

  it("a session left over from before is dealt with at the start, and one that is in use is not", async () => {
    const { sso, tabs, cleared, fire, flush, timers } = setup(provider("60s"));
    // A session of the last run (kept by `saveDirty`), and a tab on the provider's site now.
    await (
      sso as unknown as { deps: { saveDirty(k: string[]): Promise<void> } }
    ).deps.saveDirty(["shop\u0000google.com", "home\u0000google.com"]);
    tabs.set(7, "home");
    await sso.start([{ id: 7, url: login }]);
    await fire();
    await flush();
    expect(cleared).toEqual(["shop google.com"]);
    expect(timers.length).toBeGreaterThan(0);
  });
});
