import { at, expect, ext, followReplacement, go, test } from "./fixtures";

interface Rule {
  domain: string;
  action: "always" | "ask" | "plain";
  containerId?: string;
}

test.describe("domain rules", () => {
  test('"always": a plain tab that goes to the site moves into the container, and the navigation is repeated there', async ({
    facet,
  }) => {
    const W = await facet.container("Work");
    const login = await facet.openIn(
      W.name,
      at("a.localhost", "/login?user=ruled"),
    );
    await expect(login.locator("#user")).toHaveText("ruled");
    await facet.api("setDomainRule", {
      domain: "http://sub.a.localhost/anything",
      action: "always",
      containerId: W.id,
    });
    expect(await facet.api<Rule[]>("listDomainRules")).toEqual([
      { domain: "a.localhost", action: "always", containerId: W.id },
    ]);

    const original = await facet.plain(at("b.localhost", "/whoami"));
    const originalId = await facet.tabIdOf(original);
    expect(await facet.api("getTabContainer", originalId)).toBeNull();
    // The tab is replaced by a fresh one in the container (no window.opener can survive); the old one is closed.
    const page = await followReplacement(facet, original, () =>
      go(original, at("a.localhost", "/whoami?via=rule")),
    );
    await expect(page.locator("#user")).toHaveText("ruled"); // the container's login: the final request carried the container's cookie
    expect(await facet.api("getTabContainer", await facet.tabIdOf(page))).toBe(
      W.id,
    );
    expect(await facet.realCookies(at("a.localhost"))).toEqual([]);

    // The tab is in the right container now: navigating on inside the site does not loop.
    await go(page, at("a.localhost", "/whoami?second=1"));
    await expect(page.locator("#user")).toHaveText("ruled");
    expect(await facet.api("getTabContainer", await facet.tabIdOf(page))).toBe(
      W.id,
    );
    // The worker's log outlives the test (other specs' rules are in it too): count the ones about this tab and its replacement.
    const newId = await facet.tabIdOf(page);
    const rulesLog = (
      await facet.api<Array<{ message: string }>>("getLog")
    ).filter(
      (e) =>
        e.message.startsWith("domain rule:") &&
        (e.message.endsWith(`tab ${originalId}`) ||
          e.message.endsWith(`tab ${newId}`)),
    );
    expect(rulesLog).toHaveLength(1);
  });

  test("a tab in another container is moved too, but a deliberate placement is respected", async ({
    facet,
  }) => {
    const W = await facet.container("Work");
    const P = await facet.container("Personal");
    await facet.api("setDomainRule", {
      domain: "a.localhost",
      action: "always",
      containerId: W.id,
    });

    // open.html is a deliberate placement: the tab stays in P although the site has a rule.
    const stays = await facet.openIn(
      P.name,
      at("a.localhost", "/whoami?placed=1"),
    );
    await expect(stays.locator("#user")).toHaveText("anonymous");
    expect(await facet.api("getTabContainer", await facet.tabIdOf(stays))).toBe(
      P.id,
    );
    await go(stays, at("a.localhost", "/whoami?placed=2")); // same site: still exempt
    expect(await facet.api("getTabContainer", await facet.tabIdOf(stays))).toBe(
      P.id,
    );

    // A navigation to ANOTHER site's rule... the exemption covers sites, not the tab. Take b.localhost into P and go to a.localhost.
    const roaming = await facet.openIn(P.name, at("b.localhost", "/whoami"));
    expect(
      await facet.api("getTabContainer", await facet.tabIdOf(roaming)),
    ).toBe(P.id);
    const moved = await followReplacement(facet, roaming, () =>
      go(roaming, at("a.localhost", "/whoami?roam=1")),
    );
    expect(await facet.api("getTabContainer", await facet.tabIdOf(moved))).toBe(
      W.id,
    );
  });

  test('the "*" rule "plain": a container tab that goes to a site without a rule leaves its container, a rule of the site wins', async ({
    facet,
  }) => {
    const W = await facet.container("Work");
    const P = await facet.container("Personal");
    await facet.api("setDomainRule", { domain: "*", action: "plain" });
    await facet.api("setDomainRule", {
      domain: "sub.b.localhost",
      action: "always",
      containerId: P.id,
    });
    expect((await facet.api<Rule[]>("listDomainRules")).at(-1)).toEqual({
      domain: "*",
      action: "plain",
    });

    // open.html is a deliberate placement: its site is exempt, whatever "*" says.
    const tab = await facet.openIn(W.name, at("a.localhost", "/whoami"));
    expect(await facet.api("getTabContainer", await facet.tabIdOf(tab))).toBe(
      W.id,
    );
    // Another site without a rule: the tab leaves its container where it stands.
    const out = tab;
    const tabId = await facet.tabIdOf(out);
    await go(out, at("sso.localhost", "/whoami?via=fallback"));
    await expect.poll(() => facet.api("getTabContainer", tabId)).toBeNull();
    // The user may go on before the page is back: the tab ends up there. A plain tab stays plain on sites without a rule.
    await go(out, at("cdn.localhost", "/whoami"));
    await expect
      .poll(() => out.url(), { timeout: 10_000 })
      .toBe(at("cdn.localhost", "/whoami"));
    expect(
      await facet.api("getTabContainer", await facet.tabIdOf(out)),
    ).toBeNull();
    // A rule of the site wins over "*".
    const ruled = await followReplacement(facet, out, () =>
      go(out, at("b.localhost", "/whoami")),
    );
    expect(await facet.api("getTabContainer", await facet.tabIdOf(ruled))).toBe(
      P.id,
    );
  });

  test('a tab that "*" takes out of its container keeps its history: Back leads to the page it left, in the container', async ({
    facet,
  }) => {
    const A = await facet.container("A");
    // The real profile is logged in to both sites, the container to the first one.
    const real = await facet.plain(
      at("a.localhost", "/login?user=real-a&next=/whoami"),
    );
    await go(real, at("b.localhost", "/login?user=real-b&next=/whoami"));
    const tab = await facet.openIn(
      A.name,
      at("a.localhost", "/login?user=searcher&next=/whoami?q=lapland"),
    );
    await expect(tab.locator("#user")).toHaveText("searcher");
    await facet.api("setDomainRule", {
      domain: "a.localhost",
      action: "always",
      containerId: A.id,
    });
    await facet.api("setDomainRule", { domain: "*", action: "plain" });
    const tabId = await facet.tabIdOf(tab);
    const search = tab.url();
    const length = await tab.evaluate(() => {
      window.addEventListener("pagehide", () =>
        navigator.sendBeacon("/whoami?bye=1"),
      );
      return history.length;
    });
    await facet.clearLog();

    await tab.evaluate(
      (u) => void (location.href = u),
      at("b.localhost", "/whoami?via=result"),
    );
    // The same tab, now the real profile's, one history entry further.
    await expect(tab.locator("#user")).toHaveText("real-b", {
      timeout: 10_000,
    });
    expect(await facet.api("getTabContainer", tabId)).toBeNull();
    expect(await facet.tabIdOf(tab)).toBe(tabId);
    expect(await tab.evaluate(() => history.length)).toBe(length + 1);
    // What the search page sent as it went away left as the container.
    const container = (
      await facet.api<Array<{ name: string; value: string; domain: string }>>(
        "getJar",
        A.id,
      )
    ).find((c) => c.name === "sid" && c.domain.endsWith("a.localhost"))!;
    const bye = (await facet.serverLog()).filter((e) =>
      e.path.includes("bye=1"),
    );
    expect(bye).toHaveLength(1);
    expect(bye[0]!.cookie).toContain(`sid=${container.value}`);

    const back = await followReplacement(facet, tab, () =>
      tab.evaluate(() => history.back()),
    );
    expect(back.url()).toBe(search);
    await expect(back.locator("#user")).toHaveText("searcher");
    expect(await facet.api("getTabContainer", await facet.tabIdOf(back))).toBe(
      A.id,
    );
  });

  test("a plain rule still takes a fast navigation out of its container after the worker slept", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const real = await facet.plain(
      at("b.localhost", "/login?user=real-wake&next=/whoami"),
    );
    await expect(real.locator("#user")).toHaveText("real-wake");
    const tab = await facet.openIn(
      A.name,
      at("a.localhost", "/login?user=contained&next=/whoami"),
    );
    await expect(tab.locator("#user")).toHaveText("contained");
    await facet.api("setDomainRule", {
      domain: "b.localhost",
      action: "plain",
    });
    const tabId = await facet.tabIdOf(tab);

    await facet.stopServiceWorker(tab);
    await tab.evaluate(
      (u) => void (location.href = u),
      at("b.localhost", "/whoami?after=sleep"),
    );
    await expect(tab.locator("#user")).toHaveText("real-wake", {
      timeout: 10_000,
    });
    expect(await facet.api("getTabContainer", tabId)).toBeNull();
  });

  test("a page that loaded in the container before its tab left never sends a request as the real profile", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    // Both the real profile and the container are logged in to the site the tab goes to.
    const real = await facet.plain(
      at("b.localhost", "/login?user=real&next=/whoami"),
    );
    await expect(real.locator("#user")).toHaveText("real");
    const tab = await facet.openIn(
      A.name,
      at("b.localhost", "/login?user=contained&next=/whoami"),
    );
    await expect(tab.locator("#user")).toHaveText("contained");
    await go(tab, at("a.localhost", "/whoami"));
    const sid = (
      await facet.api<Array<{ name: string; value: string; domain: string }>>(
        "getJar",
        A.id,
      )
    ).find((c) => c.name === "sid" && c.domain.endsWith("b.localhost"))!.value;
    await facet.api("setDomainRule", { domain: "*", action: "plain" });
    // Every document of the site keeps asking, and once more as it goes away.
    await tab.addInitScript(() => {
      if (!location.hostname.startsWith("b.")) return;
      const doc = Math.random().toString(36).slice(2);
      const ask = () => void fetch(`/whoami?doc=${doc}`).catch(() => {});
      ask();
      setInterval(ask, 5);
      addEventListener("pagehide", () =>
        navigator.sendBeacon(`/whoami?doc=${doc}&bye=1`),
      );
    });
    await facet.clearLog();
    await tab.evaluate(
      (u) => void (location.href = u),
      at("b.localhost", "/whoami?via=result"),
    );
    await expect(tab.locator("#user")).toHaveText("real", { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 300));

    const docs = new Map<string, Set<string>>();
    for (const e of await facet.serverLog()) {
      const doc = /[?&]doc=(\w+)/.exec(e.path)?.[1];
      if (doc === undefined) continue;
      const who = e.cookie.includes(`sid=${sid}`) ? "container" : "real";
      docs.set(doc, (docs.get(doc) ?? new Set()).add(who));
    }
    // One document per identity, and none that was both.
    expect([...docs.values()].map((who) => [...who].join("+")).sort()).toEqual([
      "container",
      "real",
    ]);
  });

  test("a tab whose window a container page can still hold leaves its container as a fresh tab", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const parent = await facet.openIn(A.name, at("a.localhost", "/whoami"));
    const opened = facet.ctx.waitForEvent("page");
    await parent.evaluate(
      (u) => void ((window as any).w = window.open(u)),
      at("a.localhost", "/whoami?child=1"),
    );
    const child = await opened;
    await expect.poll(() => child.url()).toContain("child=1");
    await facet.api("setDomainRule", { domain: "*", action: "plain" });
    const out = await followReplacement(facet, child, () =>
      child.evaluate(
        (u) => void (location.href = u),
        at("b.localhost", "/whoami"),
      ),
    );
    expect(
      await facet.api("getTabContainer", await facet.tabIdOf(out)),
    ).toBeNull();
    expect(await parent.evaluate(() => (window as any).w.closed)).toBe(true);
  });

  test('the "*" rule "always": sites without a rule open in its container; without "*" nothing changes', async ({
    facet,
  }) => {
    const W = await facet.container("Work");
    const P = await facet.container("Personal");
    // Without "*": a container tab stays where it is.
    const tab = await facet.openIn(P.name, at("a.localhost", "/whoami"));
    await go(tab, at("b.localhost", "/whoami"));
    expect(await facet.api("getTabContainer", await facet.tabIdOf(tab))).toBe(
      P.id,
    );

    // Opened before the rule: with it, even this first navigation would be moved.
    const plain = await facet.plain(at("cdn.localhost", "/whoami"));
    await facet.api("setDomainRule", {
      domain: "*",
      action: "always",
      containerId: W.id,
    });
    const moved = await followReplacement(facet, tab, () =>
      go(tab, at("sso.localhost", "/whoami")),
    );
    expect(await facet.api("getTabContainer", await facet.tabIdOf(moved))).toBe(
      W.id,
    );
    const placed = await followReplacement(facet, plain, () =>
      go(plain, at("nosw.localhost", "/whoami")),
    );
    expect(
      await facet.api("getTabContainer", await facet.tabIdOf(placed)),
    ).toBe(W.id);
  });

  test("an explicit #ctr marker wins over a rule for the site", async ({
    facet,
  }) => {
    const W = await facet.container("Work");
    const P = await facet.container("Personal");
    await facet.api("setDomainRule", {
      domain: "a.localhost",
      action: "always",
      containerId: W.id,
    });
    const page = await facet.plain(at("b.localhost", "/whoami"));
    await go(
      page,
      `${at("a.localhost", "/whoami")}#ctr=${encodeURIComponent(P.name)}`,
    );
    await expect
      .poll(async () => facet.api("getTabContainer", await facet.tabIdOf(page)))
      .toBe(P.id);
    await expect.poll(() => page.url()).toBe(at("a.localhost", "/whoami"));
    await new Promise((r) => setTimeout(r, 500));
    expect(await facet.api("getTabContainer", await facet.tabIdOf(page))).toBe(
      P.id,
    ); // not sent on to Work
  });

  test("an OAuth-style popup opened from a container page is not hijacked by a rule for the site it opens", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "sso.localhost",
      action: "always",
      containerId: W.id,
    });
    const pa = await facet.openIn(
      A.name,
      at("sso.localhost", "/sso/login?user=sso-alice"),
    );
    await expect(pa.locator("#user")).toHaveText("sso-alice");
    await go(pa, at("a.localhost", "/popup-login"));
    const popupEvent = facet.ctx.waitForEvent("page");
    await pa.click("#go");
    const popup = await popupEvent;
    await expect(popup.locator("#user")).toHaveText("sso-alice");
    expect(await facet.api("getTabContainer", await facet.tabIdOf(popup))).toBe(
      A.id,
    );
  });

  test('a "plain" rule of a site keeps it out of containers under "*" always', async ({
    facet,
  }) => {
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "*",
      action: "always",
      containerId: W.id,
    });
    await facet.api("setDomainRule", {
      domain: "b.localhost",
      action: "plain",
    });
    const out = await facet.openIn(W.name, at("a.localhost", "/whoami"));
    const tabId = await facet.tabIdOf(out);
    await go(out, at("b.localhost", "/whoami"));
    await expect.poll(() => facet.api("getTabContainer", tabId)).toBeNull();
    // Still the site's own rule on the next page of it: nothing moves it back.
    await go(out, at("b.localhost", "/whoami?again=1"));
    await expect.poll(() => out.url()).toContain("again=1");
    expect(await facet.api("getTabContainer", tabId)).toBeNull();
  });

  test('a popup of a container page that is in no container is judged by "*" after the grace period', async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    const pa = await facet.openIn(
      A.name,
      at("sso.localhost", "/sso/login?user=sso-alice"),
    );
    await expect(pa.locator("#user")).toHaveText("sso-alice");
    await go(pa, at("a.localhost", "/popup-login"));
    await facet.api("setDomainRule", {
      domain: "*",
      action: "always",
      containerId: W.id,
    });
    const popupEvent = facet.ctx.waitForEvent("page");
    await pa.click("#go");
    const popup = await popupEvent;
    await new Promise((r) => setTimeout(r, 6_000));
    await facet.api("assignTab", await facet.tabIdOf(popup), null);
    // Taking a tab out of its container is a placement: the navigation that follows is exempt.
    await go(popup, at("b.localhost", "/whoami"));
    expect(
      await facet.api("getTabContainer", await facet.tabIdOf(popup)),
    ).toBeNull();
    const moved = await followReplacement(facet, popup, () =>
      go(popup, at("sso.localhost", "/whoami")),
    );
    expect(await facet.api("getTabContainer", await facet.tabIdOf(moved))).toBe(
      W.id,
    );
  });

  test('a popup taken out of containers during the grace period is judged by "*" at once', async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    const pa = await facet.openIn(
      A.name,
      at("sso.localhost", "/sso/login?user=sso-alice"),
    );
    await expect(pa.locator("#user")).toHaveText("sso-alice");
    await go(pa, at("a.localhost", "/popup-login"));
    await facet.api("setDomainRule", {
      domain: "*",
      action: "always",
      containerId: W.id,
    });
    const popupEvent = facet.ctx.waitForEvent("page");
    await pa.click("#go");
    const popup = await popupEvent;
    const popupId = await facet.tabIdOf(popup);
    // Only the inheritance of the parent's container is awaited, not the grace period: taking the tab out any earlier
    // would be undone by the inheritance still pending.
    await expect.poll(() => facet.api("getTabContainer", popupId)).toBe(A.id);
    await facet.api("assignTab", popupId, null);
    await go(popup, at("b.localhost", "/whoami"));
    expect(
      await facet.api("getTabContainer", await facet.tabIdOf(popup)),
    ).toBeNull();
    const moved = await followReplacement(facet, popup, () =>
      go(popup, at("sso.localhost", "/whoami")),
    );
    expect(await facet.api("getTabContainer", await facet.tabIdOf(moved))).toBe(
      W.id,
    );
  });

  test('the "*" rule leaves a popup of a container page alone after the grace period, a rule of the site does not', async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    const pa = await facet.openIn(
      A.name,
      at("sso.localhost", "/sso/login?user=sso-alice"),
    );
    await expect(pa.locator("#user")).toHaveText("sso-alice");
    await go(pa, at("a.localhost", "/popup-login"));
    // Set last: with "*" in force even the parent's own navigation to a site without a rule would be moved.
    await facet.api("setDomainRule", { domain: "*", action: "plain" });
    await facet.api("setDomainRule", {
      domain: "cdn.localhost",
      action: "always",
      containerId: W.id,
    });
    const popupEvent = facet.ctx.waitForEvent("page");
    await pa.click("#go");
    const popup = await popupEvent;
    await expect(popup.locator("#user")).toHaveText("sso-alice");
    // A login takes longer than the five seconds a child is not judged at all.
    await new Promise((r) => setTimeout(r, 6_000));
    await go(popup, at("b.localhost", "/whoami")); // no rule of its own: "*" would take it out of the container
    expect(await facet.api("getTabContainer", await facet.tabIdOf(popup))).toBe(
      A.id,
    );
    const moved = await followReplacement(facet, popup, () =>
      go(popup, at("cdn.localhost", "/whoami")),
    );
    expect(await facet.api("getTabContainer", await facet.tabIdOf(moved))).toBe(
      W.id,
    );
  });

  test("a tab opened by a link of a container page is judged like any other: the rule of the site it goes to applies", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    const parent = await facet.openIn(
      A.name,
      at("a.localhost", "/login?user=former&next=/form"),
    );
    await expect(parent.locator("#submit")).toBeVisible();
    await facet.api("setDomainRule", {
      domain: "a.localhost",
      action: "always",
      containerId: W.id,
    });
    await parent.click("#submit"); // <form target=_blank>: a link's tab, not a popup window
    // The tab the form opened is replaced by a fresh one in the rule's container.
    await expect
      .poll(
        async () => {
          for (const page of facet.ctx.pages()) {
            if (page === parent || page.isClosed()) continue;
            if (!page.url().includes("/whoami")) continue;
            facet.adopt(page);
            // The form's own tab may close under the question.
            const tabId = await facet.tabIdOf(page).catch(() => null);
            if (tabId === null) continue;
            return facet.api("getTabContainer", tabId);
          }
          return null;
        },
        { timeout: 15_000 },
      )
      .toBe(W.id);
    expect(
      await facet.api("getTabContainer", await facet.tabIdOf(parent)),
    ).toBe(A.id);
  });

  test('a tab a container page opens without window features is judged by the site\'s rule and by "*": a link, a window.open, a page that forwards itself', async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "a.localhost",
      action: "always",
      containerId: A.id,
    });
    await facet.api("setDomainRule", {
      domain: "cdn.localhost",
      action: "always",
      containerId: W.id,
    });
    await facet.api("setDomainRule", { domain: "*", action: "plain" });
    const containerAt = async (url: string) => {
      const found = facet.ctx.pages().filter((page) => page.url() === url);
      if (found.length !== 1) return `${found.length} tabs`;
      facet.adopt(found[0]!);
      return facet.api("getTabContainer", await facet.tabIdOf(found[0]!));
    };
    const settles = (url: string, container: string | null) =>
      expect
        .poll(() => containerAt(url).catch(String), { timeout: 15_000 })
        .toBe(container);
    const link = (to: string) =>
      at("a.localhost", `/link?target=_blank&to=${encodeURIComponent(to)}`);

    const parent = await facet.openIn(
      A.name,
      link(at("b.localhost", "/whoami?via=link")),
    );
    await parent.click("#go");
    await settles(at("b.localhost", "/whoami?via=link"), null);

    await go(parent, link(at("cdn.localhost", "/whoami?via=ruled")));
    await parent.click("#go");
    await settles(at("cdn.localhost", "/whoami?via=ruled"), W.id);

    await parent.evaluate(
      (u) => void window.open(u),
      at("b.localhost", "/whoami?via=open"),
    );
    await settles(at("b.localhost", "/whoami?via=open"), null);

    // An image result: the tab opens at the page's own site, which then forwards itself to the real one.
    const opened = facet.ctx.waitForEvent("page");
    await parent.evaluate(
      (u) => void window.open(u),
      at("a.localhost", "/whoami?via=imgres"),
    );
    const child = await opened;
    await settles(at("a.localhost", "/whoami?via=imgres"), A.id);
    await child
      .evaluate(
        (u) => void location.replace(u),
        at("b.localhost", "/whoami?via=forwarded"),
      )
      .catch(() => {}); // the tab closes under the navigation
    await settles(at("b.localhost", "/whoami?via=forwarded"), null);

    expect(
      await facet.api("getTabContainer", await facet.tabIdOf(parent)),
    ).toBe(A.id);
  });

  test("a link through Facebook's redirector opens in the container of the site it leads to", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "cdn.localhost",
      action: "always",
      containerId: W.id,
    });
    // Facebook itself is never asked: its redirector answers from here.
    await facet.ctx.route("**://l.facebook.com/**", (route) =>
      route.fulfill({ status: 200, body: "redirector" }),
    );
    const target = at("cdn.localhost", "/whoami?via=facebook&x=1");
    const link = `https://l.facebook.com/l.php?u=${encodeURIComponent(target)}&h=AT0`;

    const tab = await facet.openIn(A.name, at("a.localhost", "/whoami"));
    const moved = await followReplacement(facet, tab, () =>
      tab.evaluate((u) => void (location.href = u), link),
    );
    expect(moved.url()).toBe(target);
    expect(await facet.api("getTabContainer", await facet.tabIdOf(moved))).toBe(
      W.id,
    );

    // In a new tab, as on Facebook.
    const parent = await facet.openIn(
      A.name,
      at("a.localhost", `/link?target=_blank&to=${encodeURIComponent(link)}`),
    );
    await parent.click("#go");
    const opened = () =>
      facet.ctx.pages().filter((p) => p !== moved && p.url() === target);
    await expect.poll(() => opened().length, { timeout: 15_000 }).toBe(1);
    const page = opened()[0]!;
    facet.adopt(page);
    expect(await facet.api("getTabContainer", await facet.tabIdOf(page))).toBe(
      W.id,
    );
    await facet.ctx.unroute("**://l.facebook.com/**");
  });

  test('"ask" in a tab a link opened asks once: choosing the container it is already in opens the site there', async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const target = at("b.localhost", "/whoami?ask=link");
    const parent = await facet.openIn(
      A.name,
      at("a.localhost", `/link?target=_blank&to=${encodeURIComponent(target)}`),
    );
    await facet.api("setDomainRule", { domain: "b.localhost", action: "ask" });
    const opened = facet.ctx.waitForEvent("page");
    await parent.click("#go");
    const tab = await opened;
    facet.adopt(tab);
    await expect.poll(() => tab.url()).toContain(ext("choose.html"));
    await tab
      .getByTestId("choose-container")
      .filter({ hasText: A.name })
      .click();
    await expect.poll(() => tab.url()).toBe(target);
    await new Promise((r) => setTimeout(r, 1_500)); // a second question would have come by now
    expect(tab.url()).toBe(target);
    expect(await facet.api("getTabContainer", await facet.tabIdOf(tab))).toBe(
      A.id,
    );
  });

  for (const sso of [undefined, true])
    test(`a sign-in through a provider's page in the same tab ${sso ? "ends signed in, in the container it began in" : "breaks when the provider has an ordinary rule"}`, async ({
      facet,
    }) => {
      const A = await facet.container("A");
      const W = await facet.container("Work");
      await facet.api("setDomainRule", {
        domain: "a.localhost",
        action: "always",
        containerId: A.id,
      });
      await facet.api("setDomainRule", {
        domain: "sso.localhost",
        action: "always",
        containerId: W.id,
        ...(sso ? { sso } : {}),
      });
      let tab = await facet.openIn(A.name, at("a.localhost", "/whoami"));
      const visit = (u: string) =>
        tab.evaluate((to) => void (location.href = to), u);
      const provider = at("sso.localhost", "/whoami-sso");
      if (sso) {
        await visit(provider);
        await expect.poll(() => tab.url()).toBe(provider);
      } else {
        tab = await followReplacement(facet, tab, () => visit(provider));
      }
      // The user signs in there, and the provider sends the tab back with a code.
      const authorize = `/authorize?redirect_uri=${encodeURIComponent(at("a.localhost", "/oauth/callback"))}`;
      const signIn = at(
        "sso.localhost",
        `/sso/login?user=alice&next=${encodeURIComponent(authorize)}`,
      );
      if (sso) await visit(signIn);
      else tab = await followReplacement(facet, tab, () => visit(signIn));
      await expect(tab.locator("#user")).toHaveText(
        sso ? "alice" : "anonymous",
      );
      expect(tab.url()).toBe(at("a.localhost", "/whoami"));
      expect(await facet.api("getTabContainer", await facet.tabIdOf(tab))).toBe(
        A.id,
      );
    });

  for (const action of ["always", "ask"] as const)
    test(`a sign-in that comes back by script ends where the user opened the site, against its "${action}" rule`, async ({
      facet,
    }) => {
      const A = await facet.container("A");
      const W = await facet.container("Work");
      await facet.api("setDomainRule", {
        domain: "a.localhost",
        action,
        ...(action === "always" ? { containerId: W.id } : {}),
      });
      await facet.api("setDomainRule", {
        domain: "sso.localhost",
        action: "always",
        containerId: W.id,
        sso: true,
      });
      const tab = await facet.openIn(A.name, at("a.localhost", "/whoami"));
      for (const url of [
        at("sso.localhost", "/whoami-sso"),
        at("a.localhost", "/whoami?back=1"),
      ]) {
        await tab.evaluate((to) => void (location.href = to), url);
        await expect.poll(() => tab.url()).toBe(url);
      }
      await new Promise((r) => setTimeout(r, 1_500)); // a move would have started by now
      expect(tab.isClosed()).toBe(false);
      expect(tab.url()).toBe(at("a.localhost", "/whoami?back=1"));
      expect(await facet.api("getTabContainer", await facet.tabIdOf(tab))).toBe(
        A.id,
      );
    });

  test("a single sign-on provider: a page's link leaves the tab where it is, a typed address follows the rule", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "cdn.localhost",
      action: "always",
      containerId: W.id,
      sso: true,
    });
    const tab = await facet.openIn(A.name, at("b.localhost", "/whoami"));
    const target = at("cdn.localhost", "/whoami");

    // What a "Sign in with" button does: the page navigates the tab.
    await tab.evaluate((u) => void (location.href = u), target);
    await expect.poll(() => tab.url()).toBe(target);
    expect(await facet.api("getTabContainer", await facet.tabIdOf(tab))).toBe(
      A.id,
    );

    // The user types the address: the rule applies.
    const moved = await followReplacement(facet, tab, () =>
      go(tab, at("cdn.localhost", "/whoami?typed=1")),
    );
    expect(await facet.api("getTabContainer", await facet.tabIdOf(moved))).toBe(
      W.id,
    );
  });

  test("a page's own redirect to a site with an ordinary rule stays in its tab: it may be a sign-in", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "cdn.localhost",
      action: "always",
      containerId: W.id,
    });
    const tab = await facet.openIn(A.name, at("a.localhost", "/whoami"));
    const target = at("cdn.localhost", "/whoami");
    await tab.evaluate(
      (u) => void (location.href = u),
      at("a.localhost", `/bounce?to=${encodeURIComponent(target)}`),
    );
    await expect.poll(() => tab.url()).toBe(target);
    await new Promise((r) => setTimeout(r, 1_500)); // a move would have started by now
    expect(tab.isClosed()).toBe(false);
    expect(await facet.api("getTabContainer", await facet.tabIdOf(tab))).toBe(
      A.id,
    );
  });

  test("a server redirect of a plain tab is left alone: a sign-in chain that starts outside containers stays in one jar", async ({
    facet,
  }) => {
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "cdn.localhost",
      action: "always",
      containerId: W.id,
    });
    const tab = await facet.plain(at("b.localhost", "/whoami"));
    const target = at("cdn.localhost", "/whoami");
    await tab.evaluate(
      (u) => void (location.href = u),
      at("a.localhost", `/bounce?to=${encodeURIComponent(target)}`),
    );
    await expect.poll(() => tab.url()).toBe(target);
    await new Promise((r) => setTimeout(r, 1_500)); // a move would have started by now
    expect(tab.isClosed()).toBe(false);
    expect(await facet.api("getTabContainer", await facet.tabIdOf(tab))).toBe(
      null,
    );
  });

  test("a sign-in provider rule is exported with the rules older builds cannot read, and an import brings it back", async ({
    facet,
  }) => {
    const W = await facet.container("Work");
    const rule = {
      domain: "cdn.localhost",
      action: "always" as const,
      containerId: W.id,
      sso: true as const,
    };
    await facet.api("setDomainRule", rule);
    const file = await facet.api<{
      rules: Array<{ domain: string }>;
      moreRules?: Array<{ domain: string; sso?: true }>;
    }>("exportData", {});
    expect(file.rules.map((r) => r.domain)).not.toContain("cdn.localhost");
    expect(file.moreRules).toEqual([
      expect.objectContaining({ domain: "cdn.localhost", sso: true }),
    ]);
    await facet.api("removeDomainRule", "cdn.localhost");
    expect(await facet.api<Rule[]>("listDomainRules")).toEqual([]);
    await facet.api("importData", file);
    expect(await facet.api<Rule[]>("listDomainRules")).toEqual([rule]);
  });

  test("a typed provider address that redirects within its site follows the rule", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "a.localhost",
      action: "always",
      containerId: W.id,
      sso: true,
    });
    const tab = await facet.openIn(A.name, at("b.localhost", "/whoami"));
    const target = at("sub.a.localhost", "/whoami");
    const moved = await followReplacement(facet, tab, () =>
      go(tab, at("a.localhost", `/bounce?to=${encodeURIComponent(target)}`)),
    );
    expect(moved.url()).toBe(target);
    expect(await facet.api("getTabContainer", await facet.tabIdOf(moved))).toBe(
      W.id,
    );
  });

  test("a typed provider address that redirects to the provider's other site follows the rule", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    for (const domain of ["a.localhost", "cdn.localhost"])
      await facet.api("setDomainRule", {
        domain,
        action: "always",
        containerId: W.id,
        sso: true,
      });
    const tab = await facet.openIn(A.name, at("b.localhost", "/whoami"));
    const target = at("cdn.localhost", "/whoami");
    const moved = await followReplacement(facet, tab, () =>
      go(tab, at("a.localhost", `/bounce?to=${encodeURIComponent(target)}`)),
    );
    expect(moved.url()).toBe(target);
    expect(await facet.api("getTabContainer", await facet.tabIdOf(moved))).toBe(
      W.id,
    );
  });

  test("Back to a typed page that ended at a provider does not take the sign-in out of its container", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "cdn.localhost",
      action: "always",
      containerId: W.id,
      sso: true,
    });
    const tab = await facet.openIn(A.name, at("a.localhost", "/whoami"));
    const provider = at("cdn.localhost", "/whoami");
    await go(
      tab,
      at("a.localhost", `/bounce?to=${encodeURIComponent(provider)}`),
    );
    await expect.poll(() => tab.url()).toBe(provider);
    await tab.evaluate(() => void (location.href = "/whoami?step=2"));
    await expect.poll(() => tab.url()).toContain("step=2");
    await tab.evaluate(() => history.back());
    await expect.poll(() => tab.url()).toBe(provider);
    await new Promise((r) => setTimeout(r, 1_500)); // a move would have started by now
    expect(tab.isClosed()).toBe(false);
    expect(await facet.api("getTabContainer", await facet.tabIdOf(tab))).toBe(
      A.id,
    );
  });

  test('"ask": the choose page opens; choosing and remembering turns it into an "always" rule', async ({
    facet,
  }) => {
    const W = await facet.container("Work");
    const login = await facet.openIn(
      W.name,
      at("a.localhost", "/login?user=asked"),
    );
    await expect(login.locator("#user")).toHaveText("asked");
    await facet.api("setDomainRule", { domain: "a.localhost", action: "ask" });

    const asking = await facet.plain(at("b.localhost", "/whoami"));
    const target = at("a.localhost", "/whoami?ask=1");
    await go(asking, target);
    await expect.poll(() => asking.url()).toContain(ext("choose.html"));
    await expect(asking.getByTestId("choose-url")).toHaveText(target);
    expect(
      await facet.api("getTabContainer", await facet.tabIdOf(asking)),
    ).toBeNull();

    await asking.getByRole("switch", { name: /Remember my choice/ }).click();
    // Changing container opens the address in a fresh tab (no window.opener) and closes the choose tab.
    const page = await followReplacement(facet, asking, () =>
      asking
        .getByTestId("choose-container")
        .filter({ hasText: W.name })
        .click(),
    );
    expect(page.url()).toBe(target);
    await expect(page.locator("#user")).toHaveText("asked");
    expect(await facet.api("getTabContainer", await facet.tabIdOf(page))).toBe(
      W.id,
    );
    expect(await facet.api<Rule[]>("listDomainRules")).toEqual([
      { domain: "a.localhost", action: "always", containerId: W.id },
    ]);

    // Remembered: the next plain tab goes straight into Work, no question.
    const plainNext = await facet.plain(at("b.localhost", "/whoami"));
    const next = await followReplacement(facet, plainNext, () =>
      go(plainNext, at("a.localhost", "/whoami?ask=2")),
    );
    await expect(next.locator("#user")).toHaveText("asked");
    expect(next.url()).not.toContain("choose.html");
    expect(await facet.api("getTabContainer", await facet.tabIdOf(next))).toBe(
      W.id,
    );
  });

  test('"ask" without remembering asks again; "open without a container" proceeds plain, and remembering that stores a "plain" rule for the site', async ({
    facet,
  }) => {
    await facet.api("setDomainRule", { domain: "a.localhost", action: "ask" });
    const page = await facet.plain(at("b.localhost", "/whoami"));
    await go(page, at("a.localhost", "/whoami?q=1"));
    await expect.poll(() => page.url()).toContain("choose.html");
    await page.getByTestId("choose-none").click();
    await expect.poll(() => page.url()).toBe(at("a.localhost", "/whoami?q=1"));
    expect(
      await facet.api("getTabContainer", await facet.tabIdOf(page)),
    ).toBeNull();
    // The rule is still "ask": a navigation to another page of the site asks again.
    await go(page, at("b.localhost", "/whoami"));
    await go(page, at("a.localhost", "/whoami?q=2"));
    await expect.poll(() => page.url()).toContain("choose.html");

    await page.getByRole("switch", { name: /Remember my choice/ }).click();
    await page.getByTestId("choose-none").click();
    await expect.poll(() => page.url()).toBe(at("a.localhost", "/whoami?q=2"));
    expect(await facet.api<Rule[]>("listDomainRules")).toEqual([
      { domain: "a.localhost", action: "plain" },
    ]);
    await go(page, at("b.localhost", "/whoami"));
    await go(page, at("a.localhost", "/whoami?q=3"));
    expect(page.url()).toBe(at("a.localhost", "/whoami?q=3"));
  });

  test("the choose page has no address to work with: it says so instead of failing", async ({
    facet,
  }) => {
    const page = await facet.ctx.newPage();
    await page.goto(ext("choose.html"));
    await expect(page.getByRole("status")).toContainText("nothing to choose");
    await page.goto(
      ext(`choose.html?url=${encodeURIComponent("javascript:alert(1)")}`),
    );
    await expect(page.getByRole("status")).toContainText("nothing to choose");
    await page.close();
  });

  test("deleting a container removes its always-rules; invalid rules are refused", async ({
    facet,
  }) => {
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "github.com",
      action: "always",
      containerId: W.id,
    });
    await facet.api("setDomainRule", { domain: "reddit.com", action: "ask" });
    await expect(
      facet.api("setDomainRule", { domain: "com", action: "ask" }),
    ).rejects.toThrow(/public suffix/);
    await expect(
      facet.api("setDomainRule", {
        domain: "x.com",
        action: "always",
        containerId: "ghost",
      }),
    ).rejects.toThrow(/does not exist/);
    await facet.api("deleteContainer", W.id);
    await expect
      .poll(() => facet.api<Rule[]>("listDomainRules"))
      .toEqual([{ domain: "reddit.com", action: "ask" }]);
    expect(
      await facet.api("removeDomainRule", "https://www.reddit.com/r/x"),
    ).toBe(true);
    expect(await facet.api("removeDomainRule", "reddit.com")).toBe(false);
  });
});
