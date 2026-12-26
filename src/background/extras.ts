import { browser } from "wxt/browser";

import { type ContainerId, ruleKeyOf } from "../core";
import type { StorageAreaLike } from "../engine/storage/storage-area";
import { BridgeConsentStore } from "./bridge/consent";
import { hasNativeMessaging } from "./bridge/native-permission";
import { type ActionApi, BadgeIndicator } from "./badges";
import { ContainerUsage } from "./container-usage";
import { ContextMenu, createMenuClickHandler } from "./context-menu";
import { DomainRuleEngine } from "./domain-rule-engine";
import type { FacetEvent } from "./events";
import { ExemptionManager } from "./exemption-manager";
import type { Facet } from "./facet";
import { GroupGuard, type GuardTab } from "./group-guard";
import { GroupMark, OUTSIDE_GROUP_MESSAGE } from "./group-mark";
import { RuleStore } from "./rule-store";
import { SavedTabsRecorder, type SeenTab } from "./saved-tabs-recorder";
import { SettingsStore } from "./settings-store";
import { type SsoProgress, SsoSessions } from "./sso-sessions";
import {
  TabGroupProjection,
  type TabGroupsLike,
  type TabsLike,
} from "./tab-groups";
import { TabReopener } from "./tab-reopener";
import { retryWhileDragging } from "./tab-retry";

/** Message to the title-prefix content script of a container tab. */
export const RENAMED_MESSAGE = "facet/renamed";
/** Alarm of the group guard's periodic sweep (exists while some tab group stands for a container). */
export const GROUP_SWEEP_ALARM = "splitsession-group-sweep";
/** The sweep after the worker starts waits this long, so the tabs Chrome restores and the restore's decisions come first. */
const START_SWEEP_DELAY_MS = 1_500;

/** `chrome.storage.local` key: sign-in sessions that may still hold a provider's cookies (see `SsoSessions`). */
const SSO_DIRTY_KEY = "ssoDirty";
/** `chrome.storage.session` key: `SsoProgress`. */
const SSO_PROGRESS_KEY = "ssoProgress";

/**
 * Stage C: everything around the isolation engine that users see: settings, domain rules, tab-group projection and
 * toolbar badges. It listens to `facet.events` and to the extension events registered in `extras-listeners.ts`; the
 * engine itself does not depend on any of it.
 */
export class Extras {
  readonly settings: SettingsStore;
  /** Full only: the user's consent to the agent bridge, which gates the `agentBridge` setting. */
  readonly bridgeConsent: BridgeConsentStore | null;
  readonly rules: RuleStore;
  private readonly sso: SsoSessions;
  private ssoReady: Promise<void> = Promise.resolve();
  readonly exemptions: ExemptionManager;
  readonly groups: TabGroupProjection;
  readonly badges: BadgeIndicator;
  readonly engine: DomainRuleEngine;
  readonly guard: GroupGuard;
  readonly mark: GroupMark;
  /** Remembers a container's tabs when its last tab closes (`saved-tabs-recorder.ts`). */
  readonly saved: SavedTabsRecorder;
  /** "Open link in container" in the right-click menu of a link (`context-menu.ts`). */
  readonly menu: ContextMenu;
  /** When each container was last used, for the popup's "Recently used" order. */
  readonly usage: ContainerUsage;
  /** `contextMenus.onClicked`: registered at the top level in `extras-listeners.ts`. */
  readonly handleMenuClick: ReturnType<typeof createMenuClickHandler>;
  private readonly reopener: TabReopener;
  /** True once the worker has loaded: assignments before that are the restore of tabs after a browser start, not use. */
  private started = false;
  ready!: Promise<void>;

  constructor(
    readonly facet: Facet,
    private readonly b: typeof browser = browser,
  ) {
    const local = b.storage.local as unknown as StorageAreaLike;
    const session = b.storage.session as unknown as StorageAreaLike;
    this.bridgeConsent = __FULL__ ? new BridgeConsentStore(local) : null;
    this.settings = new SettingsStore(
      local,
      // Under `__FULL__` so that Lite does not keep the permission helper alive through the arrow function.
      __FULL__
        ? this.bridgeConsent?.guard(() => hasNativeMessaging(b))
        : undefined,
    );
    this.usage = new ContainerUsage(local, Date.now, (error) =>
      facet.log("warn", "could not save last-used times", String(error)),
    );
    this.menu = new ContextMenu(
      b.contextMenus as never,
      b.runtime as never,
      facet.log,
    );
    this.handleMenuClick = createMenuClickHandler({
      ready: async () => {
        await facet.ready;
        await this.ready;
      },
      container: (id) => facet.containers.get(id),
      open: (url, containerId, options) =>
        facet.openInContainer(url, containerId, options),
      markSite: (tabId, containerId, key) =>
        this.exemptions.markSite(tabId, containerId, key),
      log: facet.log,
    });
    this.rules = new RuleStore(
      local,
      () => new Set(facet.containers.list().map((c) => c.id)),
    );
    this.exemptions = new ExemptionManager(session);
    this.sso = new SsoSessions({
      rules: () => this.rules.all(),
      containerOf: (tabId) => facet.getTabContainer(tabId),
      // A tab that waits for the user's choice after a restart may be one of this container.
      tabsOf: (containerId) => [
        ...facet.tabs.tabsOf(containerId),
        ...facet.restore.heldIds(containerId),
      ],
      clearSite: async (containerId, site) => {
        const jar = facet.containers.jar(containerId);
        const removed = jar.removeSite(site);
        if (removed > 0) {
          facet.containers.touchJar(containerId);
          await facet.containers.flush(); // the browser may be closing: before the session is no longer noted
          facet.log(
            "info",
            `sign-in provider ${site}: ${removed} cookies cleared from container ${containerId}`,
          );
        }
        // Also when the jar has none: the last try may have left the old rules in place.
        return (
          facet.tabs.tabsOf(containerId).length === 0 ||
          (await facet.rules.invalidate(containerId))
        );
      },
      loadDirty: async () => {
        const stored = (await local.get(SSO_DIRTY_KEY))[SSO_DIRTY_KEY];
        return Array.isArray(stored)
          ? stored.filter((k): k is string => typeof k === "string")
          : [];
      },
      saveDirty: (keys) => local.set({ [SSO_DIRTY_KEY]: keys }),
      loadProgress: async () =>
        ((await session.get(SSO_PROGRESS_KEY))[SSO_PROGRESS_KEY] as
          SsoProgress | undefined) ?? null,
      saveProgress: (progress) => session.set({ [SSO_PROGRESS_KEY]: progress }),
      now: () => Date.now(),
      setTimer: (run, ms) => setTimeout(run, ms),
      clearTimer: (timer) => clearTimeout(timer as number),
    });
    this.groups = new TabGroupProjection({
      tabs: b.tabs as unknown as TabsLike,
      tabGroups: b.tabGroups as unknown as TabGroupsLike,
      area: session,
      settings: () => this.settings.get(),
      container: (id) => facet.containers.get(id),
      containers: () => facet.containers.list(),
      updateContainer: (id, patch) => facet.updateContainer(id, patch),
      containerTabs: () =>
        facet.tabs
          .entries()
          .map(([tabId, rec]) => ({ tabId, containerId: rec.containerId })),
      log: facet.log,
    });
    this.badges = new BadgeIndicator(b.action as unknown as ActionApi, {
      containerOf: (tabId) => facet.getTabContainer(tabId),
      container: (id) => facet.containers.get(id),
      ...(__FULL__ ? { bridgeOn: () => this.settings.get().agentBridge } : {}),
      isHeld: (tabId) => facet.restore.isHeld(tabId),
      heldCount: () => facet.restore.heldCount(),
    });
    this.engine = new DomainRuleEngine(this.exemptions, {
      rules: () => this.rules.all(),
      containerOf: (tabId) => facet.getTabContainer(tabId),
      markerContainer: (details) => facet.ctrDecision(details),
      replaceTab: async (tabId, containerId, url, onCreated) => {
        const newTabId = await facet.replaceTab(
          tabId,
          containerId,
          url,
          onCreated,
        );
        this.saved.willMove(tabId);
        await b.tabs.remove(tabId).catch(() => {});
        return newTabId;
      },
      navigate: async (tabId, url) => {
        // A rule moving a tab: no service worker of the target may answer the repeated navigation.
        if (facet.getTabContainer(tabId) !== null)
          await facet.prepareNavigation(url);
        await b.tabs.update(tabId, { url });
      },
      chooseUrl: (url, tabId) =>
        `${b.runtime.getURL("/choose.html" as never)}?url=${encodeURIComponent(url)}&tab=${tabId}`,
      log: facet.log,
    });

    this.saved = new SavedTabsRecorder({
      session,
      queryTabs: () => b.tabs.query({}) as Promise<SeenTab[]>,
      windowCount: async () => (await b.windows.getAll()).length,
      containerOf: (tabId) => facet.tabs.containerOf(tabId),
      tabsOf: (containerId) => facet.tabs.tabsOf(containerId),
      containerName: (id) => facet.containers.get(id)?.name,
      enabled: () => this.settings.get().rememberTabs,
      save: (id, tabs) => facet.savedTabs.set(id, tabs),
      existing: (id) => facet.savedTabs.get(id),
      log: facet.log,
    });

    this.reopener = new TabReopener({
      replaceTab: (tabId, containerId, url) => {
        const key = ruleKeyOf(url);
        // The container was chosen for this tab (a group, the user's restore): the repeated navigation is not judged by domain rules.
        return facet.replaceTab(tabId, containerId, url, (newTabId) => {
          if (key !== null)
            this.exemptions.markSite(newTabId, containerId, key);
        });
      },
      groupsIdle: () => this.groups.idle(),
      removeTab: (tabId) => this.removeWithRetry(tabId),
    });

    this.guard = new GroupGuard({
      getTab: (tabId) =>
        b.tabs.get(tabId).then(
          (t) => t as GuardTab,
          () => null,
        ),
      groupedTabs: async () =>
        ((await b.tabs.query({})) as GuardTab[]).filter((t) => t.groupId >= 0),
      groupContainer: (groupId) => this.groups.containerOfGroup(groupId),
      groupsIdle: () => this.groups.idle(),
      containerOf: (tabId) => facet.getTabContainer(tabId),
      isAssigning: (tabId) => facet.isAssigning(tabId),
      isWaiting: (tabId) => facet.restore.isWaiting(tabId),
      ownTab: (tabId) => facet.ownTabState(tabId),
      containerName: (id) => facet.containers.get(id)?.name,
      assignInPlace: (tabId, containerId) =>
        facet.assignInPlace(tabId, containerId),
      move: (tabId, containerId, url) =>
        this.reopenInContainer(tabId, containerId, url),
      splitTabs: (splitViewId) =>
        b.tabs.query({ splitViewId } as never).then(
          (tabs) => tabs as GuardTab[],
          () => [],
        ),
      ungroupSplit: (tabIds) => this.groups.ungroupSplit(tabIds),
      placeOwn: (tabId, containerId) =>
        this.groups.placeOwn(tabId, containerId),
      moved: (newTabId, _containerId, name) =>
        void this.badges.notice(newTabId, `moved to “${name}”`),
      periodic: (on) => void this.setSweepAlarm(on),
      log: facet.log,
    });

    this.mark = new GroupMark({
      containerOf: (tabId) => facet.getTabContainer(tabId),
      groupOf: (tabId) =>
        b.tabs.get(tabId).then(
          (t) => t.groupId,
          () => null,
        ),
      groupContainer: (groupId) => this.groups.containerOfGroup(groupId),
      groupsOn: () => this.settings.get().tabGroups,
      groupsIdle: () => this.groups.idle(),
      send: (tabId, message) =>
        b.tabs.sendMessage(tabId, message, { frameId: 0 }).then(
          () => undefined,
          () => undefined,
        ),
    });
    // The page asks once when it starts; changes are pushed (`refreshMark`).
    facet.addContentHandler(OUTSIDE_GROUP_MESSAGE, async (tabId, sender) => {
      if (sender.frameId !== 0) return { ok: false };
      await this.ready;
      return { ok: true, outside: await this.mark.isOutside(tabId) };
    });

    facet.events.on((event) => this.onFacetEvent(event));
    this.settings.onChange((next, previous) => {
      void facet
        .applySettings(next)
        .catch((error) =>
          facet.log("error", "applying settings failed", String(error)),
        );
      if (next.tabGroups === previous.tabGroups) return;
      void (
        next.tabGroups ? this.groups.reconcileAll() : this.groups.releaseAll()
      ).then(() =>
        this.mark.refreshMany(this.facet.tabs.entries().map(([id]) => id)),
      );
    });
  }

  /** Call right after `facet.start()`; resolves once settings, rules and exemptions are loaded. */
  start(facetReady: Promise<void>): Promise<void> {
    this.ready = facetReady.then(async () => {
      await Promise.all([
        this.settings.load(),
        this.exemptions.load(),
        this.groups.load(),
        this.rules.load(),
        this.usage.load((id) => this.facet.containers.get(id) !== undefined),
      ]);
      this.engine.restoreChildren();
      this.started = true;
      // After an update the container tabs go back in first: a sign-in may be under way in one.
      this.ssoReady = this.facet
        .settled()
        .then(async () =>
          this.sso.start(
            (await this.b.tabs.query({}))
              .filter((t) => t.id !== undefined && t.url !== undefined)
              .map((t) => ({ id: t.id!, url: t.url! })),
          ),
        );
      this.ssoReady.catch((error) =>
        this.facet.log("error", "sign-in sessions failed", String(error)),
      );
      void this.menu.rebuild(this.facet.containers.list());
      await this.saved.start();
      void this.groups.adoptExisting(); // groups Chrome kept through a restart; titles of earlier versions get the glyph
      const tabIds = [
        ...this.facet.tabs.entries().map(([id]) => id),
        ...this.facet.restore.heldIds(),
      ];
      await this.badges.applyGlobal();
      await this.badges.applyMany(tabIds);
      if (__FULL__ && this.settings.get().agentBridge)
        await this.refreshAllBadges();
      // Tabs that sit in a container's group without being in it (left from before, or missed while the worker slept).
      void this.facet
        .settled()
        .then(
          () =>
            new Promise((resolve) => setTimeout(resolve, START_SWEEP_DELAY_MS)),
        )
        .then(() => this.guard.sweep("worker started"));
    });
    return this.ready;
  }

  /**
   * Moves a loaded website into a container the only safe way: `Facet.replaceTab` opens `url` in a FRESH tab of the container at
   * the old tab's place (no opener, a new browsing context, so no other window keeps a reference to the document), the new tab
   * joins the container's group, then the old tab is closed. Resolves with the new tab's ID. Used by the group guard and by the
   * restore from leftover groups; one move per original tab at a time (`TabReopener`).
   */
  reopenInContainer(
    tabId: number,
    containerId: ContainerId,
    url: string,
  ): Promise<number> {
    return this.reopener.reopen(tabId, containerId, url);
  }

  /** The periodic sweep's alarm, created only when missing (creating it again would restart its period). */
  private async setSweepAlarm(on: boolean): Promise<void> {
    try {
      const existing = await this.b.alarms.get(GROUP_SWEEP_ALARM);
      if (on && !existing)
        await this.b.alarms.create(GROUP_SWEEP_ALARM, { periodInMinutes: 0.5 });
      else if (!on && existing) await this.b.alarms.clear(GROUP_SWEEP_ALARM);
    } catch (error) {
      this.facet.log(
        "warn",
        "group guard: could not set its alarm",
        String(error),
      );
    }
  }

  /** The agent bridge was switched on or off: every tab's badge says so (or stops saying so). */
  async refreshAllBadges(): Promise<void> {
    await this.badges.applyGlobal();
    const tabs = await this.b.tabs.query({}).catch(() => []);
    await this.badges.applyMany(
      tabs.map((t) => t.id).filter((id): id is number => id !== undefined),
    );
  }

  private onFacetEvent(event: FacetEvent): void {
    switch (event.type) {
      case "tab-assigned":
        // Not during the start: the restore of tabs after a browser start assigns many containers in a row.
        if (this.started) this.usage.touch(event.containerId);
        void this.ready.then(() => {
          this.saved.tabAssigned(event.containerId);
          this.saved.layoutChanged();
        });
        // Synchronous: this placement exempts the tab's next navigation from domain rules, and that navigation may
        // follow immediately.
        this.exemptions.markPlacement(event.tabId, event.containerId);
        this.engine.noteTabAssigned(event.tabId, event.containerId);
        this.withSso((sso) => sso.containerChanged(event.tabId));
        void this.ready.then(() => {
          void this.groups.tabAssigned(event.tabId, event.containerId);
          void this.badges.apply(event.tabId);
          void this.mark.refresh(event.tabId);
        });
        break;
      case "link-opened":
        // After tab-assigned and before the tab navigates: the placement is the link's, not a deliberate one.
        this.engine.noteChildOfContainerTab(
          event.tabId,
          event.openerTabId,
          Promise.resolve(false),
        );
        break;
      case "tab-unassigned":
        // Synchronous, like tab-assigned: a tab taken out of every container is out of its parent's hands.
        this.engine.noteTabAssigned(event.tabId, null);
        this.withSso((sso) => sso.containerChanged(event.tabId));
        void this.ready.then(() => {
          this.saved.layoutChanged();
          void this.groups.tabUnassigned(event.tabId, event.containerId);
          void this.badges.apply(event.tabId);
          void this.mark.refresh(event.tabId, true);
        });
        break;
      case "tab-replaced":
        this.exemptions.move(event.removed, event.added);
        this.engine.moveTab(event.removed, event.added);
        this.withSso((sso) => sso.moveTab(event.removed, event.added));
        void this.ready.then(() =>
          this.saved.tabReplaced(event.added, event.removed),
        );
        void this.ready.then(() => this.badges.apply(event.added));
        break;
      case "container-created":
        void this.ready.then(() =>
          this.menu.rebuild(this.facet.containers.list()),
        );
        break;
      case "container-updated":
        // Only the name is in the menu (a colour change does not touch it).
        if (event.renamed)
          void this.ready.then(() =>
            this.menu.rebuild(this.facet.containers.list()),
          );
        this.handleGroupsChanged();
        void this.ready.then(async () => {
          void this.groups.containerUpdated(event.container);
          const tabIds = this.facet.tabs.tabsOf(event.container.id);
          await this.badges.applyMany(tabIds);
          if (__FULL__ && event.renamed) {
            for (const tabId of tabIds) {
              void this.b.tabs
                .sendMessage(tabId, {
                  type: RENAMED_MESSAGE,
                  name: event.container.name,
                })
                .catch(() => {});
            }
          }
        });
        break;
      case "restore-held":
        // Waiting tabs: their badge, and the hint on the button for every other tab.
        void this.ready.then(async () => {
          await this.badges.applyGlobal();
          await this.badges.applyMany(event.tabIds);
        });
        break;
      case "container-deleted":
        this.usage.drop(event.id);
        void this.ready.then(() =>
          this.menu.rebuild(this.facet.containers.list()),
        );
        this.handleGroupsChanged();
        void this.ready.then(async () => {
          await this.groups.containerDeleted(event.id);
          await this.rules.pruneDeleted();
        });
        break;
    }
  }

  /** Closes a tab; while the user still holds a dragged tab Chrome refuses, so this waits for the drop (up to ~20 s). */
  private async removeWithRetry(tabId: number): Promise<void> {
    this.saved.willMove(tabId);
    await retryWhileDragging(() => this.b.tabs.remove(tabId)).catch(() => {});
  }

  // ---- called from extras-listeners.ts ----

  /** `tabs.onCreated`: Chrome may create a tab inside a group (it then reports no group change). */
  handleTabCreated(tab: GuardTab): void {
    if (tab.id === undefined || !(tab.groupId >= 0)) return;
    void this.facet.ready
      .then(() => this.ready)
      .then(() => this.guard.tabCreated(tab));
  }

  /** `tabs.onUpdated`: a container tab navigated or got a new title (the saved tabs need the address and title). */
  handleTabUpdated(tab: SeenTab): void {
    void this.facet.ready
      .then(() => this.ready)
      .then(() => this.saved.tabUpdated(tab));
  }

  /** A tab was created, moved, attached or detached: where container tabs stand changed. */
  handleTabLayout(): void {
    void this.facet.ready
      .then(() => this.ready)
      .then(() => this.saved.layoutChanged());
  }

  /** `tabs.onUpdated` with a `groupId`: the user may have dragged the tab into a group that stands for a container. */
  handleGroupChanged(tabId: number, groupId: number): void {
    if (groupId < 0) return;
    void this.facet.ready
      .then(() => this.ready)
      .then(() => this.guard.groupChanged(tabId, groupId));
  }

  /** `tabs.onUpdated` with a `groupId` (joined, left or moved to another group): the "⧉ " mark of a container tab follows. */
  handleGroupMembership(tabId: number): void {
    void this.facet.ready
      .then(() => this.ready)
      .then(() => this.mark.refresh(tabId));
  }

  /**
   * `tabGroups.onUpdated`: a group was retitled or recoloured. The echo of the agent-activity mark (Full: the blinking glyph in the title, our own
   * update) is dropped here: it is neither an edit of the user's nor news for the group guard. Anything else is both: the
   * guard sweeps soon, and the user may have renamed or recoloured a group of ours in Chrome's menu.
   */
  handleGroupUpdated(group: {
    id: number;
    title?: string;
    color: string;
  }): void {
    void this.facet.ready
      .then(() => this.ready)
      .then(() => {
        if (__FULL__ && this.groups.takeMarkEcho(group)) return;
        this.guard.scheduleSweep();
        return this.groups.groupUpdated(group);
      });
  }

  /** A tab attached from another window, a group created or retitled, a container renamed or deleted: sweep soon. */
  handleGroupsChanged(): void {
    void this.facet.ready
      .then(() => this.ready)
      .then(() => this.guard.scheduleSweep());
  }

  /** `alarms.onAlarm` for the periodic sweep. */
  handleAlarm(name: string): void {
    if (name !== GROUP_SWEEP_ALARM) return;
    void this.facet.ready.then(() => this.ready).then(() => this.guard.sweep());
  }

  async handleBeforeNavigate(details: {
    tabId: number;
    frameId: number;
    url: string;
    documentLifecycle?: string;
    timeStamp?: number;
  }): Promise<void> {
    if (details.frameId !== 0) return;
    await this.facet.ready;
    await this.ready;
    this.withSso((sso) => sso.approaching(details.tabId, details.url));
    try {
      await this.engine.handleBeforeNavigate(details);
    } catch (error) {
      this.facet.log("error", "domain rule failed", String(error));
    }
  }

  /** `webNavigation.onCommitted` of a main frame: see `DomainRuleEngine.handleLanded`; a provider's session is noted. */
  async handleLanded(
    details: {
      tabId: number;
      frameId: number;
      url: string;
      documentLifecycle?: string;
      timeStamp?: number;
    },
    byUser: boolean,
    redirected: boolean,
    back: boolean,
  ): Promise<void> {
    if (details.frameId !== 0) return;
    await this.facet.ready;
    await this.ready;
    // Back and Forward start no sign-in: such a page was judged when it was new.
    const byPage =
      !back && !this.engine.openedByUser(details, byUser, redirected);
    this.withSso((sso) => sso.committed(details.tabId, details.url, byPage));
    try {
      await this.engine.handleLanded(details, byUser, redirected);
    } catch (error) {
      this.facet.log("error", "domain rule failed", String(error));
    }
  }

  /** `webNavigation.onErrorOccurred` of a main frame: the tab stays where it is, unless another navigation took over. */
  async handleNavigationError(details: {
    tabId: number;
    frameId: number;
  }): Promise<void> {
    if (details.frameId !== 0) return;
    const tab = await this.b.tabs.get(details.tabId).catch(() => null);
    if (tab)
      this.withSso((sso) =>
        sso.approaching(details.tabId, tab.pendingUrl ?? ""),
      );
  }

  /** In the order of the events, once the sessions of the last worker are loaded. */
  private withSso(run: (sso: SsoSessions) => void): void {
    void this.ready
      .then(() => this.ssoReady)
      .then(
        () => run(this.sso),
        () => {}, // logged at the start
      );
  }

  handleCreatedNavigationTarget(details: {
    sourceTabId: number;
    tabId: number;
  }): void {
    // Known at once, so the first navigation of the tab can wait for it: a link's tab is judged like any other, a popup is not.
    const popup = this.b.tabs
      .get(details.tabId)
      .then((tab) => this.b.windows.get(tab.windowId))
      .then((win) => win.type === "popup")
      .catch(() => true);
    void this.ready.then(() =>
      this.engine.noteChildOfContainerTab(
        details.tabId,
        details.sourceTabId,
        popup,
      ),
    );
  }

  /** `tabs.onActivated`: a container tab became the active tab; it counts as use when its window has the focus. */
  handleTabActivated(info: { tabId: number; windowId: number }): void {
    void this.facet.ready
      .then(() => this.ready)
      .then(async () => {
        const containerId = this.facet.getTabContainer(info.tabId);
        if (containerId === null) return;
        const win = await this.b.windows.get(info.windowId).catch(() => null);
        if (win?.focused) this.usage.touch(containerId);
      });
  }

  /** `windows.onFocusChanged`: the active tab of the window that got the focus counts as used, if it is a container tab. */
  handleWindowFocus(windowId: number): void {
    if (windowId === this.b.windows.WINDOW_ID_NONE) return;
    void this.facet.ready
      .then(() => this.ready)
      .then(async () => {
        const [active] = await this.b.tabs
          .query({ active: true, windowId })
          .catch(() => []);
        if (active?.id === undefined) return;
        const containerId = this.facet.getTabContainer(active.id);
        if (containerId !== null) this.usage.touch(containerId);
      });
  }

  /** Re-applies the badge after navigation, which resets tab-specific action state. */
  handleTabRefresh(tabId: number): void {
    void this.ready.then(() =>
      this.facet.getTabContainer(tabId) !== null ||
      (__FULL__ && this.settings.get().agentBridge) ||
      this.facet.restore.isHeld(tabId)
        ? this.badges.apply(tabId)
        : undefined,
    );
  }

  handleTabAttached(tabId: number): void {
    void this.ready.then(() => {
      const containerId: ContainerId | null = this.facet.getTabContainer(tabId);
      if (containerId !== null) {
        void this.groups.tabAssigned(tabId, containerId);
        void this.mark.refresh(tabId);
      }
    });
  }

  handleTabRemoved(
    tabId: number,
    info: { isWindowClosing?: boolean } = {},
  ): void {
    const at = Date.now();
    void this.facet.ready
      .then(() => this.ready)
      .then(() =>
        this.saved.tabRemoved(tabId, info.isWindowClosing === true, at),
      );
    this.exemptions.forget(tabId);
    this.engine.forgetTab(tabId);
    // After what the tab did before it closed: `handleLanded` waits for the same two.
    void this.facet.ready
      .then(() => this.ready)
      .then(() => this.withSso((sso) => sso.closed(tabId)));
    this.mark.forget(tabId);
    this.badges.forget(tabId);
  }
}
