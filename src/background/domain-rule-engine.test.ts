import { describe, expect, it } from "vitest";

import type { DomainRule } from "../core";
import { MemoryStorageArea } from "../engine/storage/storage-area";
import { DomainRuleEngine, type NavigationDetails } from "./domain-rule-engine";
import { ExemptionManager } from "./exemption-manager";

function setup(rules: DomainRule[]) {
  const tabs = new Map<number, string | null>();
  /** Tabs no other window has a reference to: they may leave their container where they stand. */
  const unlinked = new Set<number>();
  let nextTabId = 100;
  /** Where a tab went while it was leaving: before (`in`) or after it was out of its container. */
  const instead = new Map<number, { url: string; still: "in" | "out" }>();
  const events: string[] = [];
  const exemptions = new ExemptionManager(new MemoryStorageArea());
  let clock = 1_000;
  const hold: { until: Promise<void> | null } = { until: null };
  const engine = new DomainRuleEngine(exemptions, {
    rules: () => rules,
    containerOf: (tabId) => tabs.get(tabId) ?? null,
    markerContainer: async ({ tabId, url }) =>
      url.includes("#ctr=work") && tabs.get(tabId) == null ? "work" : null,
    // What SplitSession does: a fresh tab, placed in the container (tab-assigned marks the placement), then the callback,
    // then the navigation; the old tab is closed.
    replaceTab: async (tabId, containerId, url, onCreated) => {
      const fresh = nextTabId++;
      await hold.until;
      events.push(`replace ${tabId} -> ${fresh} ${containerId} ${url}`);
      tabs.delete(tabId);
      tabs.set(fresh, containerId);
      exemptions.markPlacement(fresh, containerId);
      onCreated(fresh);
      return fresh;
    },
    canLeaveInPlace: (tabId) => unlinked.has(tabId),
    leaveInPlace: async (tabId, url, onLeft) => {
      const shown = instead.get(tabId);
      if (shown?.still === "out") tabs.set(tabId, null);
      if (shown !== undefined) return shown.url;
      events.push(`leave ${tabId} ${url}`);
      tabs.set(tabId, null);
      onLeft();
      return null;
    },
    navigate: async (tabId, url) =>
      void events.push(`navigate ${tabId} ${url}`),
    chooseUrl: (url, tabId) => `choose?url=${url}&tab=${tabId}`,
    log: () => {},
    now: () => clock,
  });
  const nav = (
    tabId: number,
    url: string,
    extra: Partial<NavigationDetails> = {},
  ) => engine.handleBeforeNavigate({ tabId, frameId: 0, url, ...extra });
  return {
    tabs,
    unlinked,
    instead,
    events,
    exemptions,
    engine,
    hold,
    nav,
    tick: (ms: number) => (clock += ms),
  };
}

const always: DomainRule = {
  domain: "github.com",
  action: "always",
  containerId: "work",
};
const ask: DomainRule = { domain: "reddit.com", action: "ask" };

describe("DomainRuleEngine", () => {
  it("moves a plain tab into the rule's container and repeats the navigation there", async () => {
    const { nav, events, tabs } = setup([always]);
    expect(await nav(1, "https://gist.github.com/x")).toBe("moved");
    // A fresh tab (no window.opener), not the old document navigated again.
    expect(events).toEqual(["replace 1 -> 100 work https://gist.github.com/x"]);
    expect(tabs.get(100)).toBe("work");
    expect(tabs.has(1)).toBe(false);
  });

  it("never re-navigates the old tab into the container: every move is a fresh tab, even from another container", async () => {
    const { nav, events, tabs } = setup([always]);
    tabs.set(1, "home");
    await nav(1, "https://github.com/");
    expect(events.some((e) => e.startsWith("navigate"))).toBe(false);
    expect(events).toEqual(["replace 1 -> 100 work https://github.com/"]);
    expect(tabs.get(100)).toBe("work");
  });

  it("the fresh tab inherits the exemption and the action history, so the loop guard still holds across replacements", async () => {
    const { nav, events, tabs } = setup([
      always,
      { domain: "gitlab.com", action: "always", containerId: "home" },
    ]);
    // The new tab's own navigation is not judged...
    await nav(1, "https://github.com/a");
    events.length = 0;
    expect(await nav(100, "https://github.com/a")).toBe("skipped");
    expect(events).toEqual([]);
    // ...but a chain of client-side redirects between ruled sites ends: each hop is a new tab with the history so far.
    let tab = 100;
    const hops: string[] = [];
    for (let i = 0; i < 8; i++) {
      tabs.set(tab, i % 2 === 0 ? "work" : "home");
      const result = await nav(
        tab,
        i % 2 === 0 ? "https://gitlab.com/" : "https://github.com/",
      );
      hops.push(result);
      if (result === "moved") tab = [...tabs.keys()].at(-1)!;
    }
    expect(hops.filter((h) => h === "moved").length).toBeLessThanOrEqual(3); // 1 above + at most 3 = the limit of 4
    expect(hops.at(-1)).toBe("skipped");
  });

  it("does not loop: the repeated navigation, and further ones on the site, are left alone", async () => {
    const { nav, events } = setup([always]);
    await nav(1, "https://github.com/a"); // moved into a fresh tab, 100
    events.length = 0;
    expect(await nav(100, "https://github.com/a")).toBe("skipped");
    expect(await nav(100, "https://github.com/b")).toBe("skipped");
    expect(events).toEqual([]);
  });

  it("leaves tabs already in the right container alone", async () => {
    const { nav, events, tabs } = setup([always]);
    tabs.set(1, "work");
    expect(await nav(1, "https://github.com/")).toBe("skipped");
    expect(events).toEqual([]);
  });

  it("moves a tab from another container", async () => {
    const { nav, events, tabs } = setup([always]);
    tabs.set(1, "home");
    expect(await nav(1, "https://github.com/")).toBe("moved");
    expect(events[0]).toBe("replace 1 -> 100 work https://github.com/");
  });

  it('"ask" sends the tab to the choose page, with its address and tab id', async () => {
    const { nav, events } = setup([ask]);
    expect(await nav(7, "https://www.reddit.com/r/x?y=1")).toBe("asked");
    expect(events).toEqual([
      "navigate 7 choose?url=https://www.reddit.com/r/x?y=1&tab=7",
    ]);
  });

  it("a deliberate placement exempts the next navigation only, and its site while the tab stays on it", async () => {
    const { nav, events, exemptions, tabs } = setup([always, ask]);
    tabs.set(1, "home");
    exemptions.markPlacement(1, "home"); // e.g. open.html put it there
    expect(await nav(1, "https://github.com/")).toBe("skipped");
    expect(await nav(1, "https://github.com/other")).toBe("skipped");
    expect(events).toEqual([]);
    expect(await nav(1, "https://www.reddit.com/")).toBe("asked"); // another site: judged again
    events.length = 0;
    expect(await nav(1, "https://github.com/")).toBe("moved"); // and github is a new visit now
  });

  it("a tab placed in a container stays exempt only while it is in that container", async () => {
    const { nav, tabs, exemptions } = setup([always]);
    tabs.set(1, "home");
    exemptions.markPlacement(1, "home");
    tabs.set(1, "other"); // moved elsewhere by something else
    expect(await nav(1, "https://github.com/")).toBe("moved");
  });

  it("an explicit #ctr marker SplitSession honours is left to the engine and exempts the repeated navigation", async () => {
    const { nav, events, tabs } = setup([always, ask]);
    expect(await nav(1, "https://www.reddit.com/#ctr=work")).toBe("skipped");
    expect(events).toEqual([]);
    tabs.set(1, "work"); // SplitSession assigned it and navigates to the clean URL
    expect(await nav(1, "https://www.reddit.com/")).toBe("skipped");
    expect(events).toEqual([]);
  });

  it("a #ctr marker SplitSession ignores (unknown name, tab already in a container, started by a page) is judged like any URL", async () => {
    const { nav, events, tabs } = setup([always, ask]);
    expect(await nav(2, "https://www.reddit.com/#ctr=ghost")).toBe("asked");
    tabs.set(3, "home");
    expect(await nav(3, "https://github.com/#ctr=work")).toBe("moved");
    expect(events.find((e) => e.startsWith("replace"))).toMatch(
      /^replace 3 -> \d+ work /,
    );
  });

  it("a child of a container page is not judged while it is being assigned, nor shortly after", async () => {
    const { nav, events, tabs, engine, tick } = setup([always]);
    tabs.set(1, "home");
    engine.noteChildOfContainerTab(2, 1);
    // The child exists but is not assigned yet.
    expect(await nav(2, "https://github.com/login/oauth")).toBe("skipped");
    // Assigned (the registry says so before SplitSession's event fires): still not judged, and so are its next hops.
    tabs.set(2, "home");
    expect(await nav(2, "https://github.com/login/oauth")).toBe("skipped");
    expect(await nav(2, "https://github.com/callback")).toBe("skipped");
    expect(events).toEqual([]);
    // Moved to another container by something else: a tab like any other.
    tabs.set(2, "elsewhere");
    expect(await nav(2, "https://github.com/")).toBe("moved");
    // The grace period is short: later on a child is subject to rules like any other tab.
    tabs.set(3, "home");
    engine.noteChildOfContainerTab(3, 1);
    tick(6_000);
    expect(await nav(3, "https://github.com/")).toBe("moved");
  });

  describe("a link through Facebook's redirector", () => {
    const facebook: DomainRule = {
      domain: "facebook.com",
      action: "always",
      containerId: "fb",
    };
    const through = (target: string) =>
      `https://l.facebook.com/l.php?u=${encodeURIComponent(target)}&h=AT0`;

    it("is judged by the site it leads to, which opens without the redirector", async () => {
      const { nav, events, tabs } = setup([facebook, always, ask]);
      tabs.set(1, "fb");
      tabs.set(2, "fb");
      expect(await nav(1, through("https://github.com/a?b=1&c=2"))).toBe(
        "moved",
      );
      expect(await nav(2, through("https://reddit.com/"))).toBe("asked");
      expect(events).toEqual([
        "replace 1 -> 100 work https://github.com/a?b=1&c=2",
        "navigate 2 choose?url=https://reddit.com/&tab=2",
      ]);
    });

    it("stays where it is when that site has no rule, or belongs in the tab's container", async () => {
      const { nav, events, tabs } = setup([facebook, always]);
      tabs.set(1, "work");
      expect(await nav(1, through("https://example.com/"))).toBe("skipped");
      expect(await nav(1, through("https://github.com/"))).toBe("skipped");
      expect(events).toEqual([]);
    });

    it("a deliberate placement and an honoured #ctr marker win over that site's rule", async () => {
      const { nav, events, tabs, exemptions } = setup([always, ask]);
      tabs.set(1, "home");
      exemptions.markPlacement(1, "home");
      expect(await nav(1, through("https://github.com/"))).toBe("skipped");
      const link = through("https://reddit.com/");
      expect(await nav(2, `${link}#ctr=work`)).toBe("skipped");
      tabs.set(2, "work");
      expect(await nav(2, link)).toBe("skipped");
      expect(events).toEqual([]);
    });

    it("follows `*` like any other link", async () => {
      const { nav, events, tabs } = setup([
        facebook,
        { domain: "*", action: "plain" },
      ]);
      tabs.set(1, "fb");
      expect(await nav(1, through("https://example.com/"))).toBe("moved");
      expect(events).toEqual(["replace 1 -> 100 null https://example.com/"]);
    });
  });

  describe("a tab opened by a link of a container page", () => {
    const link = Promise.resolve(false);

    it("is judged at once: the site's own rule applies, the placement it inherited exempts nothing", async () => {
      const { nav, events, tabs, engine, exemptions } = setup([always]);
      tabs.set(1, "home");
      engine.noteChildOfContainerTab(2, 1, link);
      tabs.set(2, "home");
      exemptions.markPlacement(2, "home");
      expect(await nav(2, "https://github.com/")).toBe("moved");
      expect(events).toEqual(["replace 2 -> 100 work https://github.com/"]);
    });

    it("stays where it is for a site of the same container, and is judged by `*`", async () => {
      const { nav, events, tabs, engine } = setup([
        { domain: "github.com", action: "always", containerId: "home" },
        { domain: "*", action: "plain" },
      ]);
      tabs.set(1, "home");
      engine.noteChildOfContainerTab(2, 1, link);
      tabs.set(2, "home");
      expect(await nav(2, "https://github.com/")).toBe("skipped");
      expect(await nav(2, "https://example.com/")).toBe("moved");
      expect(events).toEqual(["replace 2 -> 100 null https://example.com/"]);
    });

    it("`ask` asks once: a choice of the parent's container counts like any other", async () => {
      const { nav, events, tabs, engine, exemptions } = setup([ask]);
      tabs.set(1, "home");
      engine.noteChildOfContainerTab(2, 1, link);
      tabs.set(2, "home");
      expect(await nav(2, "https://www.reddit.com/")).toBe("asked");
      await engine.noteChoice(2);
      exemptions.markSite(2, "home", "reddit.com");
      expect(await nav(2, "https://www.reddit.com/")).toBe("skipped");
      expect(events).toHaveLength(1);
    });

    it("a choice does not take a popup window from its parent", async () => {
      const { nav, events, tabs, engine, tick } = setup([
        { domain: "*", action: "plain" },
      ]);
      tabs.set(1, "home");
      engine.noteChildOfContainerTab(2, 1);
      tabs.set(2, "home");
      tick(60_000);
      await engine.noteChoice(2);
      expect(await nav(2, "https://sso.example/")).toBe("skipped");
      expect(events).toEqual([]);
    });

    it("a popup window is still not judged in its first moments", async () => {
      const { nav, events, tabs, engine } = setup([always]);
      tabs.set(1, "home");
      engine.noteChildOfContainerTab(2, 1, Promise.resolve(true));
      tabs.set(2, "home");
      expect(await nav(2, "https://github.com/login/oauth")).toBe("skipped");
      expect(events).toEqual([]);
    });
  });

  describe("a single sign-on provider", () => {
    const apple: DomainRule = {
      domain: "apple.com",
      action: "always",
      containerId: "apple",
      sso: true,
    };
    const landed = { tabId: 1, frameId: 0, url: "https://www.apple.com/" };

    it("is not judged when a page takes the tab there", async () => {
      const { nav, events, tabs } = setup([apple]);
      tabs.set(1, "shop");
      expect(await nav(1, "https://id.apple.com/auth")).toBe("skipped");
      expect(events).toEqual([]);
    });

    it("moves a tab only for a navigation the user started", async () => {
      const { nav, events, tabs, engine } = setup([apple]);
      tabs.set(1, "shop");
      expect(await nav(1, landed.url)).toBe("skipped");
      expect(await engine.handleUserNavigation(landed, false)).toBe("moved");
      expect(events).toEqual(["replace 1 -> 100 apple https://www.apple.com/"]);
    });

    it("a typed address that redirects within the site counts, one that comes from another site does not", async () => {
      const { nav, events, tabs, engine } = setup([apple]);
      tabs.set(1, "shop");
      await nav(1, "http://apple.com/");
      await nav(1, "https://app.example/login");
      expect(await engine.handleUserNavigation(landed, true)).toBe("skipped");
      await nav(1, "http://apple.com/");
      expect(await engine.handleUserNavigation(landed, true)).toBe("moved");
      expect(events).toEqual(["replace 1 -> 100 apple https://www.apple.com/"]);
    });

    it("stays where the user put it, and the user's navigations to other sites are not judged twice", async () => {
      const { nav, events, tabs, engine, exemptions } = setup([apple, always]);
      tabs.set(1, "shop");
      expect(
        await engine.handleUserNavigation(
          { ...landed, url: "https://github.com/" },
          false,
        ),
      ).toBe("skipped");
      exemptions.markPlacement(1, "shop");
      await nav(1, landed.url);
      expect(await engine.handleUserNavigation(landed, false)).toBe("skipped");
      expect(events).toEqual([]);
    });

    it("a typed address that redirects to another provider site of the same container counts", async () => {
      const icloud = { ...apple, domain: "icloud.com" };
      for (const [first, outcome] of [
        [icloud, "moved"],
        [{ ...icloud, containerId: "other" }, "skipped"],
        [{ ...icloud, containerId: "home", sso: undefined }, "skipped"],
      ] as const) {
        const { nav, tabs, engine } = setup([apple, first]);
        tabs.set(1, first.sso ? "shop" : "home");
        await nav(1, "https://icloud.com/");
        expect(await engine.handleUserNavigation(landed, true)).toBe(outcome);
      }
    });

    it("a sign-in does not end the exemption of the site it began at, an address the user types does", async () => {
      const { nav, events, tabs, engine, exemptions } = setup([
        apple,
        always,
        ask,
      ]);
      for (const site of ["https://github.com/", "https://reddit.com/"]) {
        tabs.set(1, "apple");
        exemptions.markPlacement(1, "apple");
        await nav(1, site);
        await nav(1, "https://id.apple.com/auth");
        expect(await nav(1, site)).toBe("skipped");
        expect(events).toEqual([]);
      }
      await nav(1, landed.url);
      await engine.handleUserNavigation(landed, false);
      expect(await nav(1, "https://reddit.com/")).toBe("asked");
    });

    it("a tab already in the provider's container opens a typed address once", async () => {
      const { nav, events, tabs, engine } = setup([apple]);
      tabs.set(1, "apple");
      await nav(1, landed.url);
      expect(await engine.handleUserNavigation(landed, false)).toBe("skipped");
      expect(events).toEqual([]);
    });
  });

  it("children of plain tabs are judged normally", async () => {
    const { nav, engine } = setup([always]);
    engine.noteChildOfContainerTab(2, 1); // parent 1 is plain: nothing recorded
    expect(await nav(2, "https://github.com/")).toBe("moved");
  });

  describe("the fallback rule (*)", () => {
    const plain: DomainRule = { domain: "*", action: "plain" };
    const toAlma: DomainRule = {
      domain: "*",
      action: "always",
      containerId: "alma",
    };

    it("plain: takes a container tab out of its container for a site without a rule", async () => {
      const { nav, events, tabs } = setup([always, plain]);
      tabs.set(1, "home");
      expect(await nav(1, "https://example.com/")).toBe("moved");
      expect(events).toEqual(["replace 1 -> 100 null https://example.com/"]);
      expect(tabs.get(100)).toBeNull();
    });

    describe("a tab no other window can hold", () => {
      const at = (url: string) => ({ tabId: 1, frameId: 0, url });

      it("leaves its container where it stands, once the navigation has committed", async () => {
        const { nav, events, tabs, unlinked, engine } = setup([plain]);
        tabs.set(1, "home");
        unlinked.add(1);
        expect(await nav(1, "https://example.com/")).toBe("moved");
        expect(events).toEqual([]); // the old document is still there
        await engine.handleCommitted(at("https://example.com/"));
        expect(events).toEqual(["leave 1 https://example.com/"]);
        // The page loaded again, and later ones, are a plain tab's.
        expect(await nav(1, "https://example.com/")).toBe("skipped");
        await engine.handleCommitted(at("https://example.com/"));
        expect(events).toHaveLength(1);
      });

      it("is replaced by a fresh tab when its page could not be taken out, at the address it shows", async () => {
        const { nav, events, tabs, unlinked, instead, engine } = setup([plain]);
        tabs.set(1, "home");
        unlinked.add(1);
        instead.set(1, { url: "https://example.com/login", still: "in" });
        await nav(1, "https://example.com/");
        await engine.handleCommitted(at("https://example.com/"));
        expect(events).toEqual([
          "replace 1 -> 100 null https://example.com/login",
        ]);
      });

      it("goes where the user went on to while it was leaving, by the rules of that site", async () => {
        const { nav, events, tabs, unlinked, instead, engine } = setup([
          always,
          plain,
        ]);
        for (const [tabId, shown] of [
          [1, "https://example.org/"],
          [2, "https://github.com/"],
        ] as const) {
          tabs.set(tabId, "home");
          unlinked.add(tabId);
          await nav(tabId, "https://example.com/");
          instead.set(tabId, { url: shown, still: "out" });
          await engine.handleCommitted({
            ...at("https://example.com/"),
            tabId,
          });
        }
        expect(events).toEqual([
          "navigate 1 https://example.org/",
          "replace 2 -> 100 work https://github.com/",
        ]);
      });

      it("stays when a redirect led back to a site of its container, or another navigation took over", async () => {
        const { nav, events, tabs, unlinked, engine } = setup([
          { domain: "shop.com", action: "always", containerId: "home" },
          plain,
        ]);
        tabs.set(1, "home");
        unlinked.add(1);
        await nav(1, "https://example.com/authorize");
        await engine.handleCommitted(at("https://shop.com/callback"));
        await nav(1, "https://example.com/");
        await nav(1, "https://shop.com/");
        await engine.handleCommitted(at("https://shop.com/"));
        expect(events).toEqual([]);
        expect(tabs.get(1)).toBe("home");
      });
    });

    it("plain: leaves a plain tab alone", async () => {
      const { nav, events } = setup([plain]);
      expect(await nav(1, "https://example.com/")).toBe("skipped");
      expect(events).toEqual([]);
    });

    it("always: moves tabs of other containers and plain tabs into its container, and not again", async () => {
      const { nav, events, tabs } = setup([toAlma]);
      tabs.set(1, "home");
      expect(await nav(1, "https://example.com/")).toBe("moved");
      expect(await nav(2, "https://example.org/")).toBe("moved");
      expect(events).toEqual([
        "replace 1 -> 100 alma https://example.com/",
        "replace 2 -> 101 alma https://example.org/",
      ]);
      // The placed tab is exempt on its site and already in the container.
      expect(await nav(100, "https://example.com/more")).toBe("skipped");
      expect(await nav(100, "https://example.net/")).toBe("skipped");
    });

    it("a rule of the site wins over it", async () => {
      const { nav, events } = setup([always, plain]);
      expect(await nav(1, "https://github.com/")).toBe("moved");
      expect(events).toEqual(["replace 1 -> 100 work https://github.com/"]);
    });

    it("without it, sites without a rule stay where they are", async () => {
      const { nav, events, tabs } = setup([always]);
      tabs.set(1, "home");
      expect(await nav(1, "https://example.com/")).toBe("skipped");
      expect(events).toEqual([]);
    });

    it("respects deliberate placements", async () => {
      const { nav, events, tabs, exemptions } = setup([plain]);
      tabs.set(1, "home");
      exemptions.markPlacement(1, "home");
      expect(await nav(1, "https://example.com/")).toBe("skipped");
      expect(events).toEqual([]);
    });

    it("leaves a popup of a container page alone while it stays in the parent's container, even after the grace period", async () => {
      const { nav, events, tabs, engine, tick } = setup([always, plain]);
      tabs.set(1, "home");
      engine.noteChildOfContainerTab(2, 1);
      tabs.set(2, "home");
      tick(60_000);
      expect(await nav(2, "https://example.com/")).toBe("skipped");
      // A rule of the site still applies after the grace period.
      expect(await nav(2, "https://github.com/")).toBe("moved");
      // Moved elsewhere by something else: a tab like any other.
      engine.noteChildOfContainerTab(3, 1);
      tabs.set(3, "elsewhere");
      expect(await nav(3, "https://example.com/")).toBe("moved");
      expect(events).toHaveLength(2);
    });
  });

  describe("the child of a container page, outside the parent's container", () => {
    it("is judged by `*` once it is in no container, after the grace period", async () => {
      const toAlma: DomainRule = {
        domain: "*",
        action: "always",
        containerId: "alma",
      };
      const { nav, events, tabs, engine, tick } = setup([toAlma]);
      tabs.set(1, "home");
      engine.noteChildOfContainerTab(2, 1);
      tick(60_000);
      tabs.set(2, null);
      expect(await nav(2, "https://example.com/")).toBe("moved");
      expect(events).toEqual(["replace 2 -> 100 alma https://example.com/"]);
    });

    it("is forgotten after the grace period once it has left the parent's container", async () => {
      const { nav, tabs, engine, tick } = setup([
        { domain: "*", action: "plain" },
      ]);
      tabs.set(1, "home");
      engine.noteChildOfContainerTab(2, 1);
      tick(60_000);
      tabs.set(2, null);
      await nav(2, "https://example.com/");
      // Back in the old container later: no longer its parent's business.
      tabs.set(2, "home");
      expect(await nav(2, "https://example.org/")).toBe("moved");
    });
  });

  it("forgets a child that was placed outside its parent's container, even when it comes back before it navigates", async () => {
    const { nav, events, tabs, engine, exemptions, tick } = setup([
      { domain: "*", action: "plain" },
    ]);
    tabs.set(1, "home");
    engine.noteChildOfContainerTab(2, 1);
    tabs.set(2, "home");
    tick(60_000);
    // Out of its container and back: a placement each time, and no navigation in between.
    tabs.set(2, null);
    engine.noteTabAssigned(2, null);
    tabs.set(2, "home");
    engine.noteTabAssigned(2, "home");
    exemptions.markPlacement(2, "home");
    // The exemption of the placement covers the first navigation; the second one is judged by "*".
    expect(await nav(2, "https://example.com/")).toBe("skipped");
    expect(await nav(2, "https://example.org/")).toBe("moved");
    expect(events).toEqual(["replace 2 -> 100 null https://example.org/"]);
  });

  it("keeps a child that is assigned its parent's container", async () => {
    const { nav, tabs, engine, tick } = setup([
      { domain: "*", action: "plain" },
    ]);
    tabs.set(1, "home");
    engine.noteChildOfContainerTab(2, 1);
    tabs.set(2, "home");
    engine.noteTabAssigned(2, "home");
    tick(60_000);
    expect(await nav(2, "https://example.com/")).toBe("skipped");
  });

  it("ignores subframes, prerenders, non-web addresses and tabs without an id", async () => {
    const { nav, events, engine } = setup([always]);
    expect(
      await engine.handleBeforeNavigate({
        tabId: 1,
        frameId: 3,
        url: "https://github.com/",
      }),
    ).toBe("skipped");
    expect(
      await nav(1, "https://github.com/", { documentLifecycle: "prerender" }),
    ).toBe("skipped");
    expect(await nav(1, "chrome://settings")).toBe("skipped");
    expect(await nav(1, "about:blank")).toBe("skipped");
    expect(
      await nav(1, "chrome-extension://abc/open.html?url=https://github.com/"),
    ).toBe("skipped");
    expect(await nav(-1, "https://github.com/")).toBe("skipped");
    expect(events).toEqual([]);
  });

  it("a second navigation of a tab that is being moved does not move it again", async () => {
    const { nav, events, hold } = setup([always]);
    let release!: () => void;
    hold.until = new Promise((r) => (release = r));
    // An omnibox search navigates the same tab twice before the first move has finished.
    const first = nav(1, "https://github.com/search?q=x");
    const second = nav(1, "https://github.com/search?q=x");
    expect(await second).toBe("skipped");
    release();
    expect(await first).toBe("moved");
    expect(events).toEqual([
      "replace 1 -> 100 work https://github.com/search?q=x",
    ]);
    // Once the move is over the tab is judged again.
    hold.until = null;
    expect(await nav(1, "https://github.com/y")).toBe("moved");
  });

  it("a marker SplitSession ignores does not let a second navigation through while the tab is being moved", async () => {
    const { nav, events, hold } = setup([always]);
    let release!: () => void;
    hold.until = new Promise((r) => (release = r));
    // Both events wait for the marker check before either has started the move.
    const first = nav(1, "https://github.com/search?q=x#ctr=nope");
    const second = nav(1, "https://github.com/search?q=x#ctr=nope");
    expect(await second).toBe("skipped");
    release();
    expect(await first).toBe("moved");
    expect(events).toHaveLength(1);
  });

  it("stops after a few actions on one tab (loop guard of last resort)", async () => {
    const { nav, events, tabs } = setup([ask]);
    const results: string[] = [];
    for (let i = 0; i < 6; i++) {
      tabs.set(1, null);
      results.push(await nav(1, `https://reddit.com/${i}`));
    }
    expect(results).toEqual([
      "asked",
      "asked",
      "asked",
      "asked",
      "skipped",
      "skipped",
    ]);
    expect(events).toHaveLength(4);
  });

  it("unrelated sites are untouched", async () => {
    const { nav, events } = setup([always, ask]);
    expect(await nav(1, "https://example.com/")).toBe("skipped");
    expect(await nav(1, "https://notgithub.com/")).toBe("skipped");
    expect(events).toEqual([]);
  });

  it("re-checks canLeaveInPlace on commit so a window link registered mid-navigation falls back to replaceTab", async () => {
    const plain: DomainRule = { domain: "bank.test", action: "plain" };
    const { nav, engine, tabs, unlinked, events } = setup([plain]);
    tabs.set(1, "work");
    unlinked.add(1);

    expect(await nav(1, "https://bank.test/")).toBe("moved");
    expect(events).toEqual([]);
    // A related popup window appeared before commit.
    unlinked.delete(1);
    await engine.handleCommitted({
      tabId: 1,
      frameId: 0,
      url: "https://bank.test/",
    });
    expect(events).toEqual(["replace 1 -> 100 null https://bank.test/"]);
    expect(tabs.has(1)).toBe(false);
    expect(tabs.get(100)).toBeNull();
  });

  it("fallback from leaveInPlace does not trip the loop guard when the initial move was the 4th action", async () => {
    const plain: DomainRule = { domain: "bank.test", action: "plain" };
    const { nav, engine, tabs, unlinked, instead, events } = setup([
      ask,
      plain,
    ]);
    // Exhaust 3 of the 4 allowed actions within 10s.
    for (let i = 0; i < 3; i++) {
      tabs.set(1, null);
      expect(await nav(1, `https://reddit.com/${i}`)).toBe("asked");
    }
    events.length = 0;
    tabs.set(1, "work");
    unlinked.add(1);
    instead.set(1, { url: "https://bank.test/", still: "in" });

    // 4th action starts leaving in place; leaveInPlace fails and returns the same URL.
    expect(await nav(1, "https://bank.test/")).toBe("moved");
    await engine.handleCommitted({
      tabId: 1,
      frameId: 0,
      url: "https://bank.test/",
    });
    expect(events).toEqual(["replace 1 -> 100 null https://bank.test/"]);
    expect(tabs.has(1)).toBe(false);
    expect(tabs.get(100)).toBeNull();
  });
});
