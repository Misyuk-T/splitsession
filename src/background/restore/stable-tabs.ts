import { sleep } from "../../core";
import { type TabLike, urlOf } from "./types";

/** Browser start: the tab set must stay unchanged this long before the restored session is matched (at most MAX). */
const STARTUP_STABLE_MS = 400;
const STARTUP_MAX_WAIT_MS = 3_000;
/** Bounded extra wait when a grouped tab's group has no title yet (ChromeOS restores titles slightly after tabs). */
const EMPTY_GROUP_WAIT_MS = 1_000;
const POLL_MS = 100;

/** Resolves once Chrome has stopped adding, moving and loading tabs for a moment (bounded): restoring windows is done. */
export async function waitForStableTabs(
  query: () => Promise<TabLike[]>,
  queryGroups?: () => Promise<Array<{ id: number; title?: string }>>,
): Promise<void> {
  const start = Date.now();
  const deadline = start + STARTUP_MAX_WAIT_MS;
  const emptyGroupDeadline = start + EMPTY_GROUP_WAIT_MS;
  let last = "";
  let since = start;
  while (Date.now() < deadline) {
    const [tabs, groups] = await Promise.all([
      query(),
      queryGroups ? queryGroups().catch(() => []) : Promise.resolve([]),
    ]);
    const tabSig = tabs
      .map((t) => `${t.id}:${t.windowId}:${t.index}:${urlOf(t)}:${t.groupId}`)
      .sort()
      .join("|");
    const groupSig = groups
      .map((g) => `${g.id}:${g.title ?? ""}`)
      .sort()
      .join("|");
    const sig = `${tabSig}##${groupSig}`;
    const titleByGroup = new Map(groups.map((g) => [g.id, g.title ?? ""]));
    const hasEmptyGroup =
      queryGroups !== undefined &&
      tabs.some(
        (t) =>
          t.groupId !== undefined &&
          t.groupId >= 0 &&
          (titleByGroup.get(t.groupId) ?? "") === "",
      );
    if (sig !== last) {
      last = sig;
      since = Date.now();
    } else if (
      Date.now() - since >= STARTUP_STABLE_MS &&
      (!hasEmptyGroup || Date.now() >= emptyGroupDeadline)
    ) {
      return;
    }
    await sleep(POLL_MS);
  }
}
