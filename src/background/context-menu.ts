import {
  compareByName,
  type Container,
  type ContainerId,
  isHttpUrl,
  linkTarget,
  ruleKeyOf,
} from "../core";
import type { InternalOpenOptions } from "./isolation/tab-opener";
import type { Logger } from "./log";

/** The parent item of the menu that appears on a right-click on a link. */
export const MENU_PARENT_ID = "splitsession-open-link";
/** Child items: this prefix and the container's ID. */
export const MENU_ITEM_PREFIX = "splitsession-open-link:";
export const MENU_TITLE = "Open link in container";

/** The part of `chrome.contextMenus` used here. `removeAll` returns a Promise only from Chrome 123 and `create` never does, so callbacks. */
export interface MenusLike {
  removeAll(callback: () => void): void;
  create(
    properties: {
      id: string;
      title: string;
      contexts: string[];
      parentId?: string;
      targetUrlPatterns?: string[];
    },
    callback?: () => void,
  ): unknown;
}

/** `chrome.runtime`: `lastError` is only set while a callback runs. */
export interface RuntimeErrorLike {
  lastError?: { message?: string } | undefined;
}

/** `&` marks an access key in a menu title; `&&` is a literal one. */
export const menuTitle = (name: string): string => name.replace(/&/g, "&&");

/** A–Z, ignoring case and accents, then oldest first (the menu is always in this order; the popup's order is configurable). */
export function menuOrder(containers: readonly Container[]): Container[] {
  return [...containers].sort(compareByName);
}

/** "Open link in container" and one item per container. Rebuilt from scratch every time, one rebuild at a time. */
export class ContextMenu {
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly menus: MenusLike,
    private readonly runtime: RuntimeErrorLike,
    private readonly log: Logger,
  ) {}

  /** Queues a rebuild for `containers`; resolves when it is done (a failure is logged, never thrown). */
  rebuild(containers: readonly Container[]): Promise<void> {
    const wanted = menuOrder(containers);
    this.chain = this.chain.then(() => this.build(wanted));
    return this.chain;
  }

  private async build(wanted: readonly Container[]): Promise<void> {
    try {
      await this.call((done) => this.menus.removeAll(done));
      if (wanted.length === 0) return;
      await this.call((done) =>
        this.menus.create(
          {
            id: MENU_PARENT_ID,
            title: MENU_TITLE,
            contexts: ["link"],
            targetUrlPatterns: ["http://*/*", "https://*/*"],
          },
          done,
        ),
      );
      for (const c of wanted)
        await this.call((done) =>
          this.menus.create(
            {
              id: MENU_ITEM_PREFIX + c.id,
              parentId: MENU_PARENT_ID,
              title: menuTitle(c.name),
              contexts: ["link"],
            },
            done,
          ),
        ).catch((error) =>
          this.log("warn", "context menu: item not created", String(error)),
        );
    } catch (error) {
      this.log("warn", "context menu: could not be built", String(error));
    }
  }

  /** Runs a callback-style call and rejects with `runtime.lastError` when Chrome set it. */
  private call(start: (done: () => void) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        start(() => {
          const error = this.runtime.lastError; // reading it also marks it as handled
          if (error) reject(new Error(error.message ?? "contextMenus error"));
          else resolve();
        });
      } catch (error) {
        reject(error);
      }
    });
  }
}

/** What the click handler needs from the rest of the extension. */
export interface MenuClickDeps {
  /** Resolves when the engine and the extras have loaded. */
  ready(): Promise<void>;
  container(id: ContainerId): Container | undefined;
  open(
    url: string,
    containerId: ContainerId,
    options: InternalOpenOptions,
  ): Promise<number>;
  /** The user's choice wins over domain rules for this tab (`ExemptionManager.markSite`). */
  markSite?(tabId: number, containerId: ContainerId, key: string): void;
  log: Logger;
}

export interface MenuClickInfo {
  menuItemId?: string | number;
  linkUrl?: string;
}

export interface MenuClickTab {
  id?: number;
  windowId?: number;
  index?: number;
  incognito?: boolean;
}

/**
 * The handler of `contextMenus.onClicked`: opens the link in a new background tab of the chosen container, next to the
 * tab it came from (like Chrome's own "Open link in new tab"). Items that are not ours, a missing container, a link that
 * is not http(s) and incognito tabs (nothing in SplitSession handles them) are ignored. A failure is logged, nothing else.
 */
export function createMenuClickHandler(
  deps: MenuClickDeps,
): (info: MenuClickInfo, tab?: MenuClickTab) => Promise<void> {
  return async (info, tab) => {
    const itemId = String(info.menuItemId ?? "");
    if (!itemId.startsWith(MENU_ITEM_PREFIX)) return;
    try {
      await deps.ready();
      const container = deps.container(itemId.slice(MENU_ITEM_PREFIX.length));
      if (!container) return;
      const url = info.linkUrl;
      if (typeof url !== "string" || !isHttpUrl(url)) return;
      if (tab?.incognito) return;
      const key = ruleKeyOf(linkTarget(url));
      await deps.open(url, container.id, {
        active: false,
        ...(tab?.windowId !== undefined ? { windowId: tab.windowId } : {}),
        ...(tab?.index !== undefined ? { index: tab.index + 1 } : {}),
        onAssigned: (newTabId) => {
          if (key !== null) deps.markSite?.(newTabId, container.id, key);
        },
      });
    } catch (error) {
      deps.log("warn", "context menu: could not open the link", String(error));
    }
  };
}
