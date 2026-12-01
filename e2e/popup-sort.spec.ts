import type { Page } from "@playwright/test";

import { at, expect, ext, test } from "./fixtures";

async function openPopup(facet: {
  ctx: import("@playwright/test").BrowserContext;
}): Promise<Page> {
  const page = await facet.ctx.newPage();
  await page.setViewportSize({ width: 380, height: 700 });
  await page.goto(ext("popup.html"));
  await expect(page.getByRole("heading", { name: "Containers" })).toBeVisible();
  return page;
}

/** The container names in the order the popup lists them (each row's main button starts with the name). */
const order = async (page: Page, names: string[]): Promise<string[]> => {
  const rows = await page.getByTestId("container-row").allInnerTexts();
  return rows.map((text) => names.find((n) => text.includes(n)) ?? `? ${text}`);
};

const sortBy = async (page: Page, option: string) => {
  await page.getByRole("combobox", { name: "Sort" }).click();
  await page.getByRole("option", { name: option }).click();
};

test.describe("popup: sorting the containers", () => {
  test("the control shows with two containers, not with one", async ({
    facet,
  }) => {
    await facet.container("Solo");
    const one = await openPopup(facet);
    await expect(one.getByRole("combobox", { name: "Sort" })).toHaveCount(0);
    await one.close();
    await facet.container("Duo");
    const two = await openPopup(facet);
    await expect(two.getByRole("combobox", { name: "Sort" })).toBeVisible();
    await two.close();
  });

  test("created, name A–Z and recently used reorder the list, and the choice survives reopening", async ({
    facet,
  }) => {
    const c = await facet.container("Charlie");
    const a = await facet.container("Alpha");
    const b = await facet.container("Bravo");
    const names = [c.name, a.name, b.name];

    const popup = await openPopup(facet);
    expect(await order(popup, names)).toEqual([c.name, a.name, b.name]); // created: the order they were made in
    await expect(popup.getByRole("combobox", { name: "Sort" })).toContainText(
      "Created",
    );

    await sortBy(popup, "Name A–Z");
    expect(await order(popup, names)).toEqual([a.name, b.name, c.name]);
    await popup.close();

    const again = await openPopup(facet);
    await expect(again.getByRole("combobox", { name: "Sort" })).toContainText(
      "Name A–Z",
    );
    expect(await order(again, names)).toEqual([a.name, b.name, c.name]);

    await sortBy(again, "Created");
    expect(await order(again, names)).toEqual([c.name, a.name, b.name]);
    await again.close();
  });

  test('"Recently used" follows the container whose tab was activated last; never-used ones come last', async ({
    facet,
  }) => {
    const c = await facet.container("Charlie");
    const a = await facet.container("Alpha");
    const b = await facet.container("Bravo");
    const names = [c.name, a.name, b.name];
    const pa = await facet.openIn(a.name, at("a.localhost", "/whoami"));
    const pb = await facet.openIn(b.name, at("a.localhost", "/whoami?b=1"));
    const idA = await facet.tabIdOf(pa);
    const idB = await facet.tabIdOf(pb);

    // Chrome's own events: bring each tab to the front (tabs.onActivated in a focused window).
    await pa.bringToFront();
    await expect
      .poll(
        async () =>
          (
            await facet.api<Array<{ id: string; lastUsedAt?: number }>>(
              "listContainers",
            )
          ).find((x) => x.id === a.id)?.lastUsedAt,
      )
      .toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 20));
    await pb.bringToFront();
    await expect
      .poll(async () => {
        const list =
          await facet.api<Array<{ id: string; lastUsedAt?: number }>>(
            "listContainers",
          );
        const get = (id: string) =>
          list.find((x) => x.id === id)?.lastUsedAt ?? 0;
        return get(b.id) > get(a.id);
      })
      .toBe(true);

    const popup = await openPopup(facet);
    await sortBy(popup, "Recently used");
    expect(await order(popup, names)).toEqual([b.name, a.name, c.name]);

    // Activating A's tab again moves A to the top.
    await pa.bringToFront();
    await expect
      .poll(async () => {
        const list =
          await facet.api<Array<{ id: string; lastUsedAt?: number }>>(
            "listContainers",
          );
        const get = (id: string) =>
          list.find((x) => x.id === id)?.lastUsedAt ?? 0;
        return get(a.id) > get(b.id);
      })
      .toBe(true);
    await popup.reload();
    await expect(
      popup.getByRole("heading", { name: "Containers" }),
    ).toBeVisible();
    expect(await order(popup, names)).toEqual([a.name, b.name, c.name]);
    expect(idA).not.toBe(idB);
    await popup.close();
  });
});
