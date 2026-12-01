import type { Page } from "@playwright/test";

import { at, expect, test } from "./fixtures";

/**
 * Chrome's native context menu cannot be opened by Playwright, so these specs call the click handler of the menu
 * (`globalThis.facetMenuClick`, src/background/index.ts) with the `info` and `tab` Chrome would pass. Building the menu is
 * covered by unit tests (src/background/context-menu.test.ts); that the native menu shows is checked by hand.
 */
test.describe("context menu: open link in container", () => {
  type Facet = Parameters<Parameters<typeof test>[2]>[0]["facet"];

  const click = (
    facet: Facet,
    containerId: string,
    linkUrl: string,
    sourceTabId: number,
  ) =>
    facet.inWorker(
      async ([id, url, tabId]: [string, string, number]) => {
        const g = globalThis as any;
        const tab = await g.chrome.tabs.get(tabId);
        await g.facetMenuClick(
          { menuItemId: `splitsession-open-link:${id}`, linkUrl: url },
          tab,
        );
      },
      [containerId, linkUrl, sourceTabId],
    );

  /** Runs `click` and returns the tab it opened. */
  const clickAndWait = async (
    facet: Facet,
    containerId: string,
    linkUrl: string,
    source: Page,
  ): Promise<Page> => {
    const opened = facet.ctx.waitForEvent("page");
    await click(facet, containerId, linkUrl, await facet.tabIdOf(source));
    const page = await opened;
    facet.adopt(page);
    await page.waitForLoadState("domcontentloaded");
    return page;
  };

  test("the same link opens in container A and in container B, each with its own login on the first request", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const B = await facet.container("B");
    const pa = await facet.openIn(
      A.name,
      at("a.localhost", "/login?user=alice"),
    );
    const pb = await facet.openIn(B.name, at("a.localhost", "/login?user=bob"));
    await expect(pa.locator("#user")).toHaveText("alice");
    await expect(pb.locator("#user")).toHaveText("bob");
    const source = await facet.plain(at("b.localhost", "/whoami"));

    await facet.clearLog();
    const link = at("a.localhost", "/whoami?via=menu");
    const inA = await clickAndWait(facet, A.id, link, source);
    await expect(inA.locator("#user")).toHaveText("alice");
    const inB = await clickAndWait(facet, B.id, link, source);
    await expect(inB.locator("#user")).toHaveText("bob");

    expect(await facet.api("getTabContainer", await facet.tabIdOf(inA))).toBe(
      A.id,
    );
    expect(await facet.api("getTabContainer", await facet.tabIdOf(inB))).toBe(
      B.id,
    );
    // The first request of each new tab already carried that container's cookie (nothing from the real profile).
    const requests = (await facet.serverLog()).filter(
      (e) => e.path === "/whoami?via=menu",
    );
    expect(requests).toHaveLength(2);
    expect(requests.every((r) => /sid=/.test(r.cookie))).toBe(true);
    expect(new Set(requests.map((r) => r.cookie)).size).toBe(2);
    expect(await facet.realCookies(at("a.localhost"))).toEqual([]);
  });

  test("the link opens in a background tab right next to the tab it came from", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const source = await facet.plain(at("b.localhost", "/whoami"));
    const sourceId = await facet.tabIdOf(source);
    const before = await facet.tabInfo(sourceId);
    const page = await clickAndWait(
      facet,
      A.id,
      at("a.localhost", "/whoami?next=1"),
      source,
    );
    const where = await facet.inWorker(
      async ([a, b]: [number, number]) => {
        const c = (globalThis as any).chrome;
        const [x, y] = await Promise.all([c.tabs.get(a), c.tabs.get(b)]);
        return {
          sourceActive: x.active,
          newActive: y.active,
          sameWindow: x.windowId === y.windowId,
          sourceIndex: x.index,
          newIndex: y.index,
        };
      },
      [sourceId, await facet.tabIdOf(page)] as [number, number],
    );
    expect(before.windowId).toBeGreaterThan(0);
    expect(where.sameWindow).toBe(true);
    expect(where.newIndex).toBe(where.sourceIndex + 1);
    expect(where.newActive).toBe(false);
  });

  test("the user's choice wins over a domain rule: a site that is always opened in B stays in A", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const B = await facet.container("B");
    const pa = await facet.openIn(
      A.name,
      at("a.localhost", "/login?user=alice"),
    );
    await expect(pa.locator("#user")).toHaveText("alice");
    await facet.api("setDomainRule", {
      domain: "a.localhost",
      action: "always",
      containerId: B.id,
    });
    const source = await facet.plain(at("b.localhost", "/whoami"));

    const page = await clickAndWait(
      facet,
      A.id,
      at("a.localhost", "/whoami?rule=1"),
      source,
    );
    await expect(page.locator("#user")).toHaveText("alice");
    const tabId = await facet.tabIdOf(page);
    // The rule must not move it, now or after a moment (a move would replace the tab). Note: the placement mark of the engine
    // (`tab-assigned`) already exempts the first navigation, so this stays green even without the handler's own `markSite`; that
    // call is asserted in the unit test (src/background/context-menu.test.ts) and is the second layer, as in `applyChoice`.
    await new Promise((r) => setTimeout(r, 800));
    expect(await facet.api("getTabContainer", tabId)).toBe(A.id);
    expect(page.isClosed()).toBe(false);
  });

  test("a failure (unknown container, link that is not http) opens nothing and does not throw", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const source = await facet.plain(at("b.localhost", "/whoami"));
    const sourceId = await facet.tabIdOf(source);
    const count = () =>
      facet.inWorker(
        async () => (await (globalThis as any).chrome.tabs.query({})).length,
        undefined,
      );
    const before = await count();
    await click(facet, "nonexistent", at("a.localhost", "/whoami"), sourceId);
    await click(facet, A.id, "javascript:alert(1)", sourceId);
    expect(await count()).toBe(before);
  });
});
