import type { browser } from "wxt/browser";

const BLANK_COMMIT_WAIT_MS = 3_000;

type Browser = Pick<typeof browser, "scripting" | "webNavigation">;

/** Sends the tab to `url` in place of the page it shows: the history entry stays the same one. */
export async function replaceAddress(
  b: Browser,
  tabId: number,
  url: string,
): Promise<void> {
  await b.scripting.executeScript({
    target: { tabId },
    injectImmediately: true,
    func: (to: string) => location.replace(to),
    args: [url],
  });
}

/**
 * Puts an empty page in place of the one the tab shows, so that no document of the old identity is left in it.
 * Resolves once that has committed with null, or with the address of a page that came instead (`url` when none came).
 */
export async function blankPage(
  b: Browser,
  tabId: number,
  url: string,
): Promise<string | null> {
  let stop = () => {};
  const committed = new Promise<string>((resolve) => {
    const listener = (d: { tabId: number; frameId: number; url: string }) => {
      if (d.tabId === tabId && d.frameId === 0) resolve(d.url);
    };
    b.webNavigation.onCommitted.addListener(listener);
    const timer = setTimeout(() => resolve(url), BLANK_COMMIT_WAIT_MS);
    stop = () => {
      clearTimeout(timer);
      b.webNavigation.onCommitted.removeListener(listener);
    };
  });
  try {
    await replaceAddress(b, tabId, "about:blank");
    const now = await committed;
    return now === "about:blank" ? null : now;
  } catch {
    return url; // a page no script may enter (an error page)
  } finally {
    stop();
  }
}

/** The address of the latest navigation the tab started since the call: from an empty page only the user starts one. */
export function watchNavigation(
  b: Browser,
  tabId: number,
): { stop(): string | null } {
  let latest: string | null = null;
  const listener = (d: { tabId: number; frameId: number; url: string }) => {
    if (d.tabId === tabId && d.frameId === 0) latest = d.url;
  };
  b.webNavigation.onBeforeNavigate.addListener(listener);
  return {
    stop: () => {
      b.webNavigation.onBeforeNavigate.removeListener(listener);
      return latest;
    },
  };
}
