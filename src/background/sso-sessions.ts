import {
  type ContainerId,
  type DomainRule,
  findRule,
  ruleKeyOf,
  type SsoClear,
  ssoClearDelayMs,
} from "../core";

/** A sign-in provider's session in one container: `container` + the provider's site. */
const keyOf = (container: ContainerId, site: string) =>
  `${container}\u0000${site}`;
const parts = (key: string): [ContainerId, string] => {
  const at = key.indexOf("\u0000");
  return [key.slice(0, at), key.slice(at + 1)];
};

export interface SsoSessionsDeps {
  rules(): readonly DomainRule[];
  /** Container of a tab, or null for a plain tab. */
  containerOf(tabId: number): ContainerId | null;
  tabsOf(container: ContainerId): number[];
  /** Removes the provider's cookies from the container's jar. */
  clearSite(container: ContainerId, site: string): Promise<void>;
  /** Sessions that may hold the provider's cookies: survives a worker restart and a browser restart. */
  loadDirty(): Promise<string[]>;
  saveDirty(keys: string[]): Promise<void>;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
}

/**
 * Clears a single sign-on provider's cookies from the containers it was used in (rules with `sso`, containers other
 * than the rule's own), when the rule says: when the tab that visited it closes, when the container has no tab left, or
 * some seconds after the last tab left the provider. "Dirty" keys are the sessions that may hold cookies; they are
 * written down, so a worker or browser restart does not forget them.
 */
export class SsoSessions {
  /** Tabs now on a provider's site, and every provider each tab has been on while it lived. */
  private readonly on = new Map<number, string>();
  private readonly seen = new Map<number, Set<string>>();
  private readonly dirty = new Set<string>();
  private readonly timers = new Map<string, unknown>();

  constructor(private readonly deps: SsoSessionsDeps) {}

  /**
   * Worker start: the open tabs on a provider's site are known again, and the sessions left over from before are dealt
   * with as if their triggers had just happened.
   */
  async start(tabs: ReadonlyArray<{ id: number; url: string }>): Promise<void> {
    for (const key of await this.deps.loadDirty()) this.dirty.add(key);
    for (const tab of tabs) this.committed(tab.id, tab.url, false);
    for (const key of [...this.dirty]) await this.settle(key, null);
  }

  /** A main frame committed `url` in the tab (also called for every tab at the start). */
  committed(tabId: number, url: string, persist = true): void {
    const container = this.deps.containerOf(tabId);
    const site = ruleKeyOf(url);
    const previous = this.on.get(tabId);
    const rule = site === null ? undefined : findRule(this.deps.rules(), url);
    const key =
      container !== null &&
      site !== null &&
      rule?.sso !== undefined &&
      rule.sso !== "keep" &&
      rule.containerId !== container
        ? keyOf(container, site)
        : undefined;
    if (key === previous) return;
    this.on.delete(tabId);
    if (key !== undefined) {
      this.on.set(tabId, key);
      let seen = this.seen.get(tabId);
      if (!seen) this.seen.set(tabId, (seen = new Set()));
      seen.add(key);
      this.cancel(key);
      if (!this.dirty.has(key)) {
        this.dirty.add(key);
        if (persist) void this.save();
      }
    }
    if (previous !== undefined) void this.settle(previous, "left");
  }

  /** The tab moved to another container (or out of every one): what it was doing for the old one is over. */
  containerChanged(tabId: number): void {
    const previous = this.on.get(tabId);
    if (
      previous !== undefined &&
      parts(previous)[0] !== this.deps.containerOf(tabId)
    ) {
      this.on.delete(tabId);
      void this.settle(previous, "left");
    }
  }

  /** The tab closed. */
  closed(tabId: number): void {
    const seen = this.seen.get(tabId) ?? new Set<string>();
    const key = this.on.get(tabId);
    this.on.delete(tabId);
    this.seen.delete(tabId);
    for (const visited of key !== undefined ? new Set([...seen, key]) : seen)
      void this.settle(visited, "closed", tabId);
    // A container may have lost its last tab without ever having shown this provider in it.
    for (const other of this.dirty)
      if (!seen.has(other) && other !== key)
        void this.settle(other, "elsewhere", tabId);
  }

  private visitors(key: string): number {
    return [...this.on.values()].filter((k) => k === key).length;
  }

  private cancel(key: string): void {
    const timer = this.timers.get(key);
    if (timer === undefined) return;
    this.deps.clearTimer(timer);
    this.timers.delete(key);
  }

  /**
   * What the rule asks for now that `key` lost a visitor (`left`: the tab went elsewhere, `closed`: the tab closed;
   * `elsewhere`: some tab closed, maybe the container's last one) or the worker started (`null`: every trigger counts
   * as having happened). `closing` is the tab that is closing and still listed.
   */
  private async settle(
    key: string,
    event: "left" | "closed" | "elsewhere" | null,
    closing?: number,
  ): Promise<void> {
    if (!this.dirty.has(key) || this.visitors(key) > 0) return;
    const [container, site] = parts(key);
    const mode: SsoClear | undefined = findRule(
      this.deps.rules(),
      `https://${site}/`,
    )?.sso;
    if (mode === undefined || mode === "keep") {
      // The rule no longer asks for anything: nothing is kept in mind for it.
      this.dirty.delete(key);
      return this.save();
    }
    const delay = ssoClearDelayMs(mode);
    if (delay !== null) {
      if (event === "elsewhere") return;
      this.cancel(key);
      this.timers.set(
        key,
        this.deps.setTimer(
          () => {
            this.timers.delete(key);
            void this.clear(key);
          },
          event === null ? 0 : delay,
        ),
      );
      return;
    }
    if (mode === "tab") {
      const tabStillHere = [...this.seen.values()].some((s) => s.has(key));
      if ((event === "closed" || event === null) && !tabStillHere)
        await this.clear(key);
      return;
    }
    const open = this.deps.tabsOf(container).filter((id) => id !== closing);
    if (event !== "left" && open.length === 0) await this.clear(key);
  }

  private async clear(key: string): Promise<void> {
    if (this.visitors(key) > 0) return;
    const [container, site] = parts(key);
    this.dirty.delete(key);
    await this.deps.clearSite(container, site);
    await this.save();
  }

  private save(): Promise<void> {
    return this.deps.saveDirty([...this.dirty]);
  }
}
