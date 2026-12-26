import { browser } from "wxt/browser";

import type { Extras } from "./extras";
import { on } from "./on-event";

/** `webNavigation` transition types of a navigation the user started in the tab: an address typed or picked, a bookmark. */
const USER_NAVIGATIONS: ReadonlySet<string | undefined> = new Set([
  "typed",
  "auto_bookmark",
  "generated",
  "keyword",
  "keyword_generated",
  "start_page",
]);

/** Top-level, synchronous registration (like `registerListeners`), so each of these events wakes a stopped worker. */
export function registerExtrasListeners(
  extras: Extras,
  b: typeof browser = browser,
): void {
  const nav = b.webNavigation;
  on(nav.onBeforeNavigate, (d) => void extras.handleBeforeNavigate(d));
  on(nav.onCreatedNavigationTarget, (d) =>
    extras.handleCreatedNavigationTarget(d),
  );
  on(nav.onErrorOccurred, (d) => void extras.handleNavigationError(d));
  on(nav.onCommitted, (d) => {
    if (d.frameId === 0) extras.handleTabRefresh(d.tabId);
    const qualifiers = d.transitionQualifiers ?? [];
    const back = qualifiers.includes("forward_back"); // comes with the page's original transition type
    void extras.handleLanded(
      d,
      USER_NAVIGATIONS.has(d.transitionType) &&
        !back &&
        !qualifiers.includes("client_redirect"),
      qualifiers.includes("server_redirect"),
      back,
    );
  });
  on(b.tabs.onCreated, (tab) => {
    extras.handleTabCreated(tab);
    extras.handleTabLayout();
  });
  on(b.tabs.onUpdated, (tabId, change, tab) => {
    if (change.url !== undefined || change.title !== undefined)
      extras.handleTabUpdated(tab);
    if (change.status === "loading" || change.url !== undefined)
      extras.handleTabRefresh(tabId);
    if (change.groupId !== undefined) {
      extras.handleGroupChanged(tabId, change.groupId);
      extras.handleGroupMembership(tabId);
    }
    // Chrome 140+: the tab joined or left a split view; a pair of two containers must not stay in a container's group.
    if ((change as { splitViewId?: number }).splitViewId !== undefined)
      extras.handleGroupsChanged();
  });
  on(b.tabs.onActivated, (info) => {
    extras.handleTabRefresh(info.tabId);
    extras.handleTabActivated(info);
  });
  on(b.windows.onFocusChanged, (windowId) =>
    extras.handleWindowFocus(windowId),
  );
  // The right-click menu on links ("Open link in container"); the extras' `ready` is awaited inside the handler.
  on(
    b.contextMenus.onClicked,
    (info, tab) => void extras.handleMenuClick(info, tab),
  );
  on(b.tabs.onAttached, (tabId) => {
    extras.handleTabAttached(tabId);
    extras.handleTabLayout();
    extras.handleGroupsChanged(); // dropped into a group of this window: no group change is reported for it
  });
  on(b.tabs.onRemoved, (tabId, info) => extras.handleTabRemoved(tabId, info));
  on(b.tabs.onMoved, () => extras.handleTabLayout());
  on(b.tabs.onDetached, () => extras.handleTabLayout());
  on(
    b.tabGroups.onRemoved,
    (group) =>
      void extras.ready?.then(() => extras.groups.groupRemoved(group.id)),
  );
  on(b.tabGroups.onCreated, () => extras.handleGroupsChanged());
  on(b.tabGroups.onUpdated, (group) => extras.handleGroupUpdated(group));
  on(b.alarms.onAlarm, (alarm) => extras.handleAlarm(alarm.name));
}
