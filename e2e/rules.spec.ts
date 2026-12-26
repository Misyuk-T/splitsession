import {
  at,
  expect,
  ext,
  type Facet,
  followReplacement,
  go,
  test,
} from "./fixtures";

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
    // Another site without a rule: the tab is replaced by a plain one.
    const out = await followReplacement(facet, tab, () =>
      go(tab, at("sso.localhost", "/whoami?via=fallback")),
    );
    expect(
      await facet.api("getTabContainer", await facet.tabIdOf(out)),
    ).toBeNull();
    // A plain tab stays plain on sites without a rule.
    await go(out, at("cdn.localhost", "/whoami"));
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
    const tab = await facet.openIn(W.name, at("a.localhost", "/whoami"));
    const out = await followReplacement(facet, tab, () =>
      go(tab, at("b.localhost", "/whoami")),
    );
    expect(
      await facet.api("getTabContainer", await facet.tabIdOf(out)),
    ).toBeNull();
    // Still the site's own rule on the next page of it: nothing moves it back.
    await go(out, at("b.localhost", "/whoami?again=1"));
    expect(
      await facet.api("getTabContainer", await facet.tabIdOf(out)),
    ).toBeNull();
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

  for (const sso of [undefined, "tab"])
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

  test("a single sign-on provider: a page's link leaves the tab where it is, a typed address follows the rule", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "cdn.localhost",
      action: "always",
      containerId: W.id,
      sso: "keep",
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

  test("a single sign-on provider's cookies are cleared from the container when the tab that visited it closes", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "cdn.localhost",
      action: "always",
      containerId: W.id,
      sso: "tab",
    });
    const hostCookies = async () =>
      (await facet.api<Array<{ domain: string }>>("getJar", A.id)).filter((c) =>
        c.domain.endsWith("cdn.localhost"),
      );
    const tab = await facet.openIn(A.name, at("b.localhost", "/whoami"));
    const login = at("cdn.localhost", "/login?user=provider&next=/whoami");
    await tab.evaluate((u) => void (location.href = u), login);
    await expect.poll(() => tab.url()).toContain("/whoami");
    await expect
      .poll(async () => (await hostCookies()).length)
      .toBeGreaterThan(0);
    // Back to the shop: leaving the provider is not closing the tab.
    await expect(tab.locator("#user")).toHaveText("provider"); // the redirect has landed
    await tab.evaluate(
      (u) => void (location.href = u),
      at("b.localhost", "/whoami?back=1"),
    );
    await expect.poll(() => tab.url()).toContain("back=1");
    expect(await hostCookies()).not.toEqual([]);
    await tab.close();
    await expect.poll(hostCookies, { timeout: 10_000 }).toEqual([]);
  });

  test("a link that opens a tab through a redirector follows the rule of the site it leads to", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "cdn.localhost",
      action: "always",
      containerId: W.id,
    });
    const target = at("cdn.localhost", "/whoami");
    const bounce = at(
      "a.localhost",
      `/bounce?to=${encodeURIComponent(target)}`,
    );
    const parent = await facet.openIn(
      A.name,
      at("b.localhost", `/link?target=_blank&to=${encodeURIComponent(bounce)}`),
    );
    await parent.click("#go");
    const landed = () =>
      facet.ctx.pages().filter((page) => page.url() === target);
    const containerThere = async () => {
      if (landed().length !== 1) return `${landed().length} tabs`;
      facet.adopt(landed()[0]!);
      return facet.api("getTabContainer", await facet.tabIdOf(landed()[0]!));
    };
    await expect
      .poll(() => containerThere().catch(String), { timeout: 15_000 }) // the tab may be replaced under the question
      .toBe(W.id);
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
      sso: "60s" as const,
    };
    await facet.api("setDomainRule", rule);
    const file = await facet.api<{
      rules: Array<{ domain: string }>;
      moreRules?: Array<{ domain: string; sso?: string }>;
    }>("exportData", {});
    expect(file.rules.map((r) => r.domain)).not.toContain("cdn.localhost");
    expect(file.moreRules).toEqual([
      expect.objectContaining({ domain: "cdn.localhost", sso: "60s" }),
    ]);
    await facet.api("removeDomainRule", "cdn.localhost");
    expect(await facet.api<Rule[]>("listDomainRules")).toEqual([]);
    await facet.api("importData", file);
    expect(await facet.api<Rule[]>("listDomainRules")).toEqual([rule]);
  });

  const visitProvider = async (facet: Facet, mode: string) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "cdn.localhost",
      action: "always",
      containerId: W.id,
      sso: mode,
    });
    const tab = await facet.openIn(A.name, at("b.localhost", "/whoami"));
    const jar = async () =>
      (await facet.api<Array<{ domain: string }>>("getJar", A.id)).filter((c) =>
        c.domain.endsWith("cdn.localhost"),
      ).length;
    await tab.evaluate(
      (u) => void (location.href = u),
      at("cdn.localhost", "/login?user=provider&next=/whoami"),
    );
    await expect.poll(jar).toBeGreaterThan(0);
    await expect(tab.locator("#user")).toHaveText("provider"); // the redirect has landed
    await tab.evaluate(
      (u) => void (location.href = u),
      at("b.localhost", "/whoami?back=1"),
    );
    await expect.poll(() => tab.url()).toContain("back=1");
    return { tab, jar };
  };

  test("a typed provider address that redirects within its site follows the rule", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "a.localhost",
      action: "always",
      containerId: W.id,
      sso: "keep",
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

  test("Back to a typed page that ended at a provider does not take the sign-in out of its container", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "cdn.localhost",
      action: "always",
      containerId: W.id,
      sso: "keep",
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

  const restartWorker = async (facet: Facet) => {
    const other = await facet.plain(at("nosw.localhost", "/whoami"));
    await facet.stopServiceWorker(other);
    await other.reload(); // wakes a new worker
    await expect
      .poll(() => facet.api("listContainers").then(Boolean, () => false))
      .toBe(true);
  };

  test('a sign-in popup that outlasts the worker is still left alone by "*"', async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const pa = await facet.openIn(A.name, at("a.localhost", "/popup-login"));
    await facet.api("setDomainRule", { domain: "*", action: "plain" });
    const opened = facet.ctx.waitForEvent("page");
    await pa.click("#go");
    const popup = await opened;
    await expect.poll(() => popup.url()).toContain("localhost");
    await new Promise((r) => setTimeout(r, 5_500)); // the first moments are over
    const step = at("sso.localhost", "/whoami-sso"); // the placement's free navigation is spent here
    await popup.evaluate((u) => void (location.href = u), step);
    await expect.poll(() => popup.url()).toBe(step);
    await restartWorker(facet);
    const callback = at("b.localhost", "/whoami?callback=1");
    await popup.evaluate((u) => void (location.href = u), callback);
    await new Promise((r) => setTimeout(r, 2_000)); // a move would have come by now
    expect(popup.isClosed()).toBe(false);
    expect(popup.url()).toBe(callback);
    expect(await facet.api("getTabContainer", await facet.tabIdOf(popup))).toBe(
      A.id,
    );
  });

  test("a slow return to the provider holds the clearing off, one that comes to nothing does not", async ({
    facet,
  }) => {
    test.setTimeout(90_000);
    const { tab, jar } = await visitProvider(facet, "15s");
    await tab.evaluate(
      (u) => void (location.href = u),
      at("cdn.localhost", "/slow?ms=20000"),
    );
    await new Promise((r) => setTimeout(r, 19_000));
    expect(await jar()).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 6_000)); // the provider has given up
    expect(await jar()).toBeGreaterThan(0); // the wait starts again
    await expect.poll(jar, { timeout: 25_000 }).toBe(0);
  });

  test("a sign-in survives a restart of the worker, and the tab's end still clears it", async ({
    facet,
  }) => {
    const { tab, jar } = await visitProvider(facet, "tab");
    await restartWorker(facet);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await jar()).toBeGreaterThan(0);
    await tab.close();
    await expect.poll(jar, { timeout: 10_000 }).toBe(0);
  });

  test("an account the user opened in another container is not cleared", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const W = await facet.container("Work");
    await facet.api("setDomainRule", {
      domain: "cdn.localhost",
      action: "always",
      containerId: W.id,
      sso: "tab",
    });
    const tab = await facet.openIn(
      A.name,
      at("cdn.localhost", "/login?user=second&next=/whoami"),
    );
    await expect(tab.locator("#user")).toHaveText("second");
    await tab.close();
    await new Promise((r) => setTimeout(r, 1_000));
    const again = await facet.openIn(A.name, at("cdn.localhost", "/whoami"));
    await expect(again.locator("#user")).toHaveText("second");
  });

  test("a sign-in provider's cookies are cleared when the container has no tab left", async ({
    facet,
  }) => {
    const { tab, jar } = await visitProvider(facet, "container");
    expect(await jar()).toBeGreaterThan(0);
    await tab.close();
    await expect.poll(jar, { timeout: 10_000 }).toBe(0);
  });

  test("a sign-in provider's cookies are cleared some seconds after the tab left", async ({
    facet,
  }) => {
    test.setTimeout(60_000);
    const { jar } = await visitProvider(facet, "15s");
    await new Promise((r) => setTimeout(r, 5_000));
    expect(await jar()).toBeGreaterThan(0); // not yet
    await expect.poll(jar, { timeout: 25_000 }).toBe(0);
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
