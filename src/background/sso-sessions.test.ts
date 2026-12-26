import { describe, expect, it } from "vitest";

import type { DomainRule } from "../core";
import { type SsoProgress, SsoSessions } from "./sso-sessions";

const provider = (sso: DomainRule["sso"]): DomainRule => ({
  domain: "google.com",
  action: "always",
  containerId: "google",
  sso,
});

function setup(
  rule: DomainRule,
  stored: {
    dirty?: string[];
    progress?: SsoProgress | null;
  } = {},
) {
  let clock = 0;
  const tabs = new Map<number, string | null>();
  const cleared: string[] = [];
  const refuse = { now: false };
  const timers: Array<{ run: () => void; ms: number; live: boolean }> = [];
  const sso = new SsoSessions({
    rules: () => [rule],
    containerOf: (tabId) => tabs.get(tabId) ?? null,
    tabsOf: (container) =>
      [...tabs].filter(([, c]) => c === container).map(([id]) => id),
    clearSite: async (container, site) => {
      if (refuse.now) return false;
      cleared.push(`${container} ${site}`);
      return true;
    },
    loadDirty: async () => stored.dirty ?? [],
    saveDirty: async (keys) => void (stored.dirty = keys),
    loadProgress: async () => stored.progress ?? null,
    saveProgress: async (progress) => void (stored.progress = progress),
    now: () => clock,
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
  return {
    sso,
    tabs,
    cleared,
    refuse,
    timers,
    fire,
    flush,
    stored,
    tick: (ms: number) => (clock += ms),
  };
}

const login = "https://accounts.google.com/signin";
const shop = "https://shop.example/";

describe("SsoSessions", () => {
  it("clears a timed session once the last tab has left, and not while one is still there", async () => {
    const { sso, tabs, cleared, timers, fire, flush } = setup(provider("15s"));
    tabs.set(1, "shop");
    tabs.set(2, "shop");
    sso.committed(1, login, true);
    sso.committed(2, login, true);
    sso.committed(1, shop, true);
    await flush();
    expect(timers).toHaveLength(0); // tab 2 is still there
    sso.committed(2, shop, true);
    await flush();
    expect(timers.map((t) => t.ms)).toEqual([15_000]);
    await fire();
    expect(cleared).toEqual(["shop google.com"]);
  });

  it("a visit during the wait cancels the clearing", async () => {
    const { sso, tabs, cleared, fire, flush } = setup(provider("60s"));
    tabs.set(1, "shop");
    sso.committed(1, login, true);
    sso.committed(1, shop, true);
    await flush();
    sso.committed(1, login, true);
    await fire();
    expect(cleared).toEqual([]);
  });

  it("'tab': clears when the tab that visited it closes, not when it only leaves", async () => {
    const { sso, tabs, cleared, flush } = setup(provider("tab"));
    tabs.set(1, "shop");
    sso.committed(1, login, true);
    sso.committed(1, shop, true);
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
    sso.committed(1, login, true);
    sso.committed(1, shop, true);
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
      sso.committed(1, login, true);
      sso.committed(2, login, true);
      sso.committed(1, shop, true);
      sso.committed(2, shop, true);
      sso.closed(1);
      sso.closed(2);
      await fire();
      await flush();
      expect(cleared).toEqual([]);
    }
  });

  it("after a restart of the browser or the extension a session stays while its container has a tab", async () => {
    const dirty = ["shop\u0000google.com", "home\u0000google.com"];
    const { sso, tabs, cleared, flush } = setup(provider("tab"), { dirty });
    tabs.set(7, "home"); // the sign-in may be waiting at a bank in this one
    await sso.start([{ id: 7, url: shop }]);
    expect(cleared).toEqual(["shop google.com"]);
    sso.closed(7);
    await flush();
    expect(cleared).toEqual(["shop google.com", "home google.com"]);
  });

  it("a restart of the worker alone changes nothing: waits go on, and a tab that has gone on to a bank still counts", async () => {
    const first = setup(provider("60s"));
    first.tabs.set(1, "shop");
    first.sso.committed(1, login, true);
    first.sso.committed(1, shop, true);
    await first.flush();
    const second = setup(provider("60s"), first.stored);
    second.tabs.set(1, "shop");
    second.tick(20_000);
    await second.sso.start([{ id: 1, url: shop }]);
    expect(second.timers.filter((t) => t.live).map((t) => t.ms)).toEqual([
      40_000,
    ]);

    const tab = setup(provider("tab"));
    tab.tabs.set(1, "shop");
    tab.sso.committed(1, login, true);
    tab.sso.committed(1, shop, true);
    const again = setup(provider("tab"), tab.stored);
    again.tabs.set(1, "shop");
    await again.sso.start([{ id: 1, url: shop }]);
    expect(again.cleared).toEqual([]);
    again.sso.closed(1);
    await again.flush();
    expect(again.cleared).toEqual(["shop google.com"]);
    // The tab closed while no worker ran.
    const late = setup(provider("tab"), {
      ...tab.stored,
      dirty: ["shop\u0000google.com"],
      progress: { seen: [[1, ["shop\u0000google.com"]]], due: [] },
    });
    await late.sso.start([]);
    expect(late.cleared).toEqual(["shop google.com"]);
  });

  it("a visit the user started is no sign-in, unless a page has signed in there already", async () => {
    const { sso, tabs, cleared, fire } = setup(provider("15s"));
    tabs.set(1, "shop");
    sso.committed(1, login, false);
    sso.committed(1, shop, true);
    await fire();
    expect(cleared).toEqual([]);
    sso.committed(1, login, true);
    sso.committed(1, shop, true);
    sso.committed(1, login, false); // still there: no clearing under the user's hands
    await fire();
    expect(cleared).toEqual([]);
    sso.committed(1, shop, true);
    await fire();
    expect(cleared).toEqual(["shop google.com"]);
  });

  it("never clears the container that has become the rule's own", async () => {
    for (const mode of ["tab", "15s"] as const) {
      const rule = provider(mode);
      const { sso, tabs, cleared, fire, stored } = setup(rule);
      tabs.set(1, "shop");
      sso.committed(1, login, true);
      sso.committed(1, shop, true);
      rule.containerId = "shop";
      sso.closed(1);
      await fire();
      expect(cleared).toEqual([]);
      expect(stored.dirty).toEqual([]);
    }
  });

  it("closing the tab does not start the wait again", async () => {
    const { sso, tabs, timers, flush } = setup(provider("60s"));
    tabs.set(1, "shop");
    sso.committed(1, login, true);
    sso.committed(1, shop, true);
    sso.closed(1);
    await flush();
    expect(timers).toHaveLength(1);
  });

  it("'container': clears when the last tab moves to another container", async () => {
    const { sso, tabs, cleared, flush } = setup(provider("container"));
    tabs.set(1, "shop");
    sso.committed(1, login, true);
    sso.committed(1, shop, true);
    tabs.set(1, "home");
    sso.containerChanged(1);
    await flush();
    expect(cleared).toEqual(["shop google.com"]);
  });

  it("a page the user has open at the provider holds the clearing off, and so does one on its way there", async () => {
    const { sso, tabs, cleared, timers, fire, flush } = setup(provider("15s"));
    tabs.set(1, "shop");
    tabs.set(2, "shop");
    sso.committed(1, login, false);
    sso.committed(2, login, true);
    sso.committed(2, shop, true);
    await flush();
    expect(timers).toHaveLength(0);
    sso.committed(1, shop, true);
    await flush();
    sso.approaching(2, login);
    await flush();
    expect(timers.map((t) => t.live)).toEqual([false]); // however long the page takes
    sso.closed(1);
    await fire();
    expect(cleared).toEqual([]);
    sso.approaching(2, ""); // it never came
    await flush();
    expect(timers.map((t) => [t.live, t.ms])).toEqual([
      [false, 15_000],
      [true, 15_000],
    ]);
    await fire();
    expect(cleared).toEqual(["shop google.com"]);
  });

  it("a navigation to the provider that ends elsewhere, or with its tab, starts the wait again", async () => {
    for (const end of ["elsewhere", "closed"]) {
      const { sso, tabs, cleared, fire, flush } = setup(provider("15s"));
      tabs.set(1, "shop");
      sso.committed(1, login, true);
      sso.committed(1, shop, true);
      await flush();
      sso.approaching(1, login);
      await fire();
      expect(cleared).toEqual([]);
      if (end === "closed") sso.closed(1);
      else sso.committed(1, shop, true);
      await fire();
      expect(cleared).toEqual(["shop google.com"]);
    }
  });

  it("tries again when Chrome refuses the new rules, and keeps the session noted until then", async () => {
    const { sso, tabs, cleared, refuse, fire, stored } = setup(provider("tab"));
    tabs.set(1, "shop");
    sso.committed(1, login, true);
    refuse.now = true;
    sso.closed(1);
    await fire();
    expect(cleared).toEqual([]);
    expect(stored.dirty).toEqual(["shop\u0000google.com"]);
    refuse.now = false;
    await fire();
    expect(cleared).toEqual(["shop google.com"]);
    expect(stored.dirty).toEqual([]);
  });

  it("follows a tab whose ID changes", async () => {
    const { sso, tabs, cleared, flush } = setup(provider("tab"));
    tabs.set(1, "shop");
    sso.committed(1, login, true);
    tabs.delete(1);
    tabs.set(2, "shop");
    sso.moveTab(1, 2);
    sso.closed(2);
    await flush();
    expect(cleared).toEqual(["shop google.com"]);
  });
});
