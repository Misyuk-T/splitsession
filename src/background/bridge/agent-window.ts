import type { browser } from "wxt/browser";

import { sleep } from "../../core";
import type { StorageAreaLike } from "../../engine/storage/storage-area";

type Browser = typeof browser;

/** `storage.session` key holding the ID of the agents' window (it survives the worker stopping, not a browser restart). */
export const AGENT_WINDOW_KEY = "agentWindowId";

/** `storage.session` key holding the ID of the last ordinary window the user focused that is not the agents' window. */
export const LAST_USER_WINDOW_KEY = "lastUserWindowId";

/** How long a window that takes no tabs may need to be gone. */
const CLOSING_MS = 500;

export interface AgentWindowDeps {
  b: Browser;
  /** `storage.session`. */
  area: StorageAreaLike;
  /** The "Open agent tabs in a separate window" setting, read at every open. */
  enabled: () => boolean;
}

/**
 * The agents' window: tabs an agent opens itself (open_tab, open_in_container) go into one ordinary window of this Chrome
 * profile instead of the one the user is working in. Chrome has no window title API, so the window is told apart by its ID,
 * kept in `storage.session`. It is created on the first open, without taking focus, and reused while it exists; when the
 * user closes it, the next open makes a new one. An explicit `windowId` from the agent always wins, and with the setting
 * off nothing changes: tabs open in the current window.
 */
export class AgentWindow {
  private creating: Promise<number | undefined> | null = null;
  /** The blank tab a new window starts with; closed once the first real tab is in the window. */
  private placeholder: number | null = null;

  constructor(private readonly d: AgentWindowDeps) {}

  /**
   * The window to open an agent's tab in: the agent's own choice if it gave one, else the agents' window (made on demand),
   * else `undefined` (the setting is off, or no window could be made: Chrome then uses the current window).
   */
  async resolve(explicit?: number): Promise<number | undefined> {
    if (explicit !== undefined || !this.d.enabled()) return explicit;
    if (this.creating) return this.creating;
    const found = await this.existing();
    if (found !== null) return found;
    // Two tabs opened at once must not make two windows.
    this.creating ??= this.create().finally(() => {
      this.creating = null;
    });
    return this.creating;
  }

  /**
   * Opens a tab in that window; `create` makes it and returns its ID. A window the user is closing still looks open for a
   * moment, but a tab made in it fails or goes with it (usually at once: a tab lost later is not noticed). Once the
   * agents' window is gone, the tab is made in a new one, unless `alive` throws: the user switched the agent off.
   */
  async open(
    explicit: number | undefined,
    create: (windowId: number | undefined) => Promise<number>,
    alive: () => void = () => {},
  ): Promise<number> {
    const windowId = await this.resolve(explicit);
    const closed = async () =>
      explicit === undefined &&
      windowId !== undefined &&
      (await this.closes(windowId));
    try {
      const tabId = await create(windowId);
      await this.opened(windowId);
      const tab = await this.d.b.tabs.get(tabId).catch(() => null);
      if (tab || !(await closed())) return tabId;
    } catch (error) {
      if (!(await closed())) throw error;
    }
    alive();
    const fresh = await this.resolve();
    const tabId = await create(fresh);
    await this.opened(fresh);
    return tabId;
  }

  /** The tab the caller asked for is in `windowId`: if that is the agents' window, its blank first tab can go. */
  async opened(windowId: number | undefined): Promise<void> {
    const blank = this.placeholder;
    if (blank === null || windowId === undefined) return;
    if ((await this.stored()) !== windowId) return;
    const tabs = await this.d.b.tabs.query({ windowId }).catch(() => []);
    if (!tabs.some((t) => t.id === blank))
      this.placeholder = null; // already gone
    else if (tabs.length > 1) {
      this.placeholder = null;
      await this.d.b.tabs.remove(blank).catch(() => {});
    } // else: it is the window's only tab, so closing it would close the window; wait for the real tab
  }

  /** Whether `windowId` is the agents' window. */
  async isAgentWindow(windowId: number): Promise<boolean> {
    return (await this.stored()) === windowId;
  }

  /** A window got the focus (`windows.onFocusChanged`): remember it when it is an ordinary window of the user's. */
  async noteFocus(windowId: number): Promise<void> {
    if (windowId < 0 || (await this.stored()) === windowId) return;
    const win = await this.d.b.windows.get(windowId).catch(() => null);
    if (!win || (win.type !== undefined && win.type !== "normal")) return;
    await this.d.area.set({ [LAST_USER_WINDOW_KEY]: windowId }).catch(() => {});
  }

  /**
   * The ordinary window the user is working in: the last-focused one, or when that is the agents' window the last
   * non-agents window that had the focus, else any other ordinary window (the focused one first).
   */
  async userWindow(): Promise<number | undefined> {
    const agent = await this.stored();
    const last = await this.d.b.windows
      .getLastFocused({ windowTypes: ["normal"] })
      .catch(() => null);
    if (last?.id !== undefined && last.id !== agent) return last.id;
    try {
      const id = (await this.d.area.get(LAST_USER_WINDOW_KEY))[
        LAST_USER_WINDOW_KEY
      ];
      if (typeof id === "number" && id !== agent) {
        const win = await this.d.b.windows.get(id).catch(() => null);
        if (win && (win.type === undefined || win.type === "normal")) return id;
      }
    } catch {
      // fall through to any other window
    }
    const all = await this.d.b.windows
      .getAll({ windowTypes: ["normal"] })
      .catch(() => []);
    const others = all.filter((w) => w.id !== undefined && w.id !== agent);
    return (others.find((w) => w.focused) ?? others[0])?.id;
  }

  private async stored(): Promise<number | null> {
    try {
      const id = (await this.d.area.get(AGENT_WINDOW_KEY))[AGENT_WINDOW_KEY];
      return typeof id === "number" ? id : null;
    } catch {
      return null;
    }
  }

  /** The stored window, if it is still there. */
  private async existing(): Promise<number | null> {
    const id = await this.stored();
    if (id === null) return null;
    const win = await this.d.b.windows.get(id).catch(() => null);
    return win && (win.type === undefined || win.type === "normal") ? id : null;
  }

  /** Whether the window is gone, now or in a moment. */
  private async closes(windowId: number): Promise<boolean> {
    for (let waited = 0; waited <= CLOSING_MS; waited += 50) {
      if (waited) await sleep(50);
      const win = await this.d.b.windows.get(windowId).catch(() => null);
      if (!win) return true;
    }
    return false;
  }

  private async create(): Promise<number | undefined> {
    try {
      const win = await this.d.b.windows.create({
        url: "about:blank",
        type: "normal",
        state: "normal",
        focused: false,
      });
      if (win?.id === undefined) return undefined;
      this.placeholder = win.tabs?.[0]?.id ?? null;
      await this.d.area.set({ [AGENT_WINDOW_KEY]: win.id }).catch(() => {});
      return win.id;
    } catch {
      return undefined; // no window could be made: the tab opens where the user is, as with the setting off
    }
  }
}
