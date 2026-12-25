import type { Page } from "@playwright/test";

import { at, expect, ext, type Facet, test } from "./fixtures";

async function openPopup(facet: Facet): Promise<Page> {
  const page = await facet.ctx.newPage();
  await page.setViewportSize({ width: 380, height: 700 });
  await page.goto(ext("popup.html"));
  await expect(page.getByRole("heading", { name: "Containers" })).toBeVisible();
  return page;
}

const jarSize = async (facet: Facet, id: string) =>
  (await facet.api<unknown[]>("getJar", id)).length;

test.describe("clearing the cookies of a container", () => {
  test("the edit form's button clears one container's cookies after a confirmation, and leaves the others alone", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    const B = await facet.container("B");
    const a = await facet.openIn(
      A.name,
      at("a.localhost", "/login?user=alice"),
    );
    await expect(a.locator("#user")).toHaveText("alice");
    const b = await facet.openIn(B.name, at("a.localhost", "/login?user=bob"));
    await expect(b.locator("#user")).toHaveText("bob");
    await expect.poll(() => jarSize(facet, A.id)).toBeGreaterThan(0);
    const before = await jarSize(facet, A.id);
    const other = await jarSize(facet, B.id);

    const popup = await openPopup(facet);
    const row = popup.getByTestId("container-row").filter({ hasText: A.name });
    await row.hover();
    await row.getByRole("button", { name: `Edit ${A.name}` }).click();
    await popup.getByTestId("clear-cookies").click();
    const dialog = popup.getByRole("alertdialog");
    await expect(dialog).toContainText(`Clear the cookies of “${A.name}”?`);
    await expect(dialog).toContainText(
      before === 1 ? "The cookie of this container" : `All ${before} cookies`,
    );
    // Cancel: nothing happens.
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect(await jarSize(facet, A.id)).toBe(before);

    await popup.getByTestId("clear-cookies").click();
    await popup
      .getByRole("alertdialog")
      .getByRole("button", { name: "Clear cookies" })
      .click();
    await expect(popup.getByRole("status")).toContainText("Cleared");
    expect(await jarSize(facet, A.id)).toBe(0);
    expect(await jarSize(facet, B.id)).toBe(other);
    // The container's tab keeps working; its next request carries no cookie.
    await a.goto(at("a.localhost", "/whoami"));
    await expect(a.locator("#user")).not.toHaveText("alice");
  });

  test("the API refuses an unknown container and reports an empty one", async ({
    facet,
  }) => {
    const A = await facet.container("A");
    expect(await facet.api("clearJar", A.id)).toBe(0);
    await expect(facet.api("clearJar", "nosuchid")).rejects.toThrow();
  });
});
