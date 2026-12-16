import type { browser } from "wxt/browser";

import { ContainerError } from "../../engine/storage/container-store";
import { waitForNewTab } from "../tab-retry";

type Tabs = Pick<typeof browser.tabs, "get" | "remove">;

function stillAt(
  tab: { url?: string; pendingUrl?: string },
  url: string,
): boolean {
  return tab.url === url && (!tab.pendingUrl || tab.pendingUrl === url);
}

/** Read the committed and pending URLs together. Owl may return an ID before lookup sees it. */
export async function getNewBlank(tabs: Tabs, id: number) {
  const tab = __OWL__
    ? await waitForNewTab(id, () => tabs.get(id))
    : await tabs.get(id);
  if (!stillAt(tab, "about:blank"))
    throw new ContainerError(
      "The new tab is no longer confirmed blank. Left its page unchanged.",
    );
  return tab;
}

/** Best effort: the browser has no atomic check-and-remove operation. Preserve the placement error. */
export async function removeIfUnchanged(
  tabs: Tabs,
  id: number,
  initialUrl: string,
) {
  const tab = await tabs.get(id).catch(() => undefined);
  if (tab && stillAt(tab, initialUrl)) await tabs.remove(id).catch(() => {});
}
