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

/** Chrome refused the container's new rules: the clearing is tried again this much later. */
const RETRY_MS = 15_000;

/** What a worker restart must not forget (`storage.session`: gone with the browser session, as tab IDs are). */
export interface SsoProgress {
  /** Every provider each open tab has been on while it lived. */
  seen: Array<[number, string[]]>;
  /** When a timed session is to be cleared. */
  due: Array<[string, number]>;
}

export interface SsoSessionsDeps {
  rules(): readonly DomainRule[];
  /** Container of a tab, or null for a plain tab. */
  containerOf(tabId: number): ContainerId | null;
  tabsOf(container: ContainerId): number[];
  /** Removes the provider's cookies from the container's jar. False: Chrome may still send them. */
  clearSite(container: ContainerId, site: string): Promise<boolean>;
  /** Sessions that may hold the provider's cookies: survives a worker restart and a browser restart. */
  loadDirty(): Promise<string[]>;
  saveDirty(keys: string[]): Promise<void>;
  /** Null after a browser start and after an update of the extension. */
  loadProgress(): Promise<SsoProgress | null>;
  saveProgress(progress: SsoProgress): Promise<void>;
  now(): number;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
}

/**
 * Clears a single sign-on provider's cookies from the containers it was used in (rules with `sso`, containers other
 * than the rule's own), when the rule says: when the tab that visited it closes, when the container has no tab left, or
 * some seconds after the last tab left the provider. "Dirty" keys are the sessions that may hold cookies; they are
 * written down, so a worker or browser restart does not forget them. A visit the user started is no sign-in and does not
 * count (a second account in another container).
 */
export class SsoSessions {
  /** Tabs now on a provider's site, and every provider each tab has been on while it lived. */
  private readonly on = new Map<number, string>();
  private readonly seen = new Map<number, Set<string>>();
  /** Tabs on their way to a provider's site: as good as there, however long the page takes. */
  private readonly coming = new Map<number, string>();
  private readonly dirty = new Set<string>();
  private readonly timers = new Map<string, unknown>();
  private readonly due = new Map<string, number>();

  constructor(private readonly deps: SsoSessionsDeps) {}

  /**
   * Worker start: everything goes on where it was, less the tabs closed meanwhile. When that is not known (the browser
   * or the extension has restarted), a session stays as long as its container has one of the tabs open now.
   */
  async start(tabs: ReadonlyArray<{ id: number; url: string }>): Promise<void> {
    const [dirty, progress] = await Promise.all([
      this.deps.loadDirty(),
      this.deps.loadProgress(),
    ]);
    for (const key of dirty) this.dirty.add(key);
    const open = new Set(tabs.map((tab) => tab.id));
    const seen =
      progress?.seen ??
      dirty.flatMap((key) =>
        this.deps
          .tabsOf(parts(key)[0])
          .map((tabId): [number, string[]] => [tabId, [key]]),
      );
    for (const [tabId, keys] of seen)
      if (open.has(tabId))
        this.seen.set(
          tabId,
          new Set([...(this.seen.get(tabId) ?? []), ...keys]),
        );
    for (const [key, at] of progress?.due ?? []) this.due.set(key, at);
    for (const tab of tabs) this.committed(tab.id, tab.url, false);
    for (const key of [...this.dirty]) await this.settle(key, "resumed");
    this.saveProgress();
  }

  /** A main frame committed `url` in the tab. `byPage`: a page led there. A visit by the user alone leaves nothing to clear. */
  committed(tabId: number, url: string, byPage: boolean): void {
    const previous = this.on.get(tabId);
    const key = this.keyAt(tabId, url);
    if (key !== undefined && byPage && !this.dirty.has(key)) {
      this.dirty.add(key);
      void this.save();
    }
    const coming = this.coming.get(tabId);
    this.coming.delete(tabId);
    if (coming !== undefined && coming !== key)
      void this.settle(coming, "closed");
    if (key === previous) return;
    this.on.delete(tabId);
    if (key !== undefined) {
      this.on.set(tabId, key);
      this.seen.set(tabId, (this.seen.get(tabId) ?? new Set()).add(key));
      this.cancel(key);
      this.saveProgress();
    }
    if (previous !== undefined) void this.settle(previous, "left");
  }

  /** The tab is on its way to `url` ("": it is not on its way anywhere any more). Nothing is cleared before it is there. */
  approaching(tabId: number, url: string): void {
    const key = this.keyAt(tabId, url);
    const before = this.coming.get(tabId);
    if (key === before) return;
    this.coming.delete(tabId);
    if (key !== undefined) {
      this.coming.set(tabId, key);
      this.cancel(key);
    }
    if (before !== undefined) void this.settle(before, "closed");
  }

  /** The session a tab at `url` is in, if it is one to clear some time. */
  private keyAt(tabId: number, url: string): string | undefined {
    const container = this.deps.containerOf(tabId);
    const site = ruleKeyOf(url);
    if (container === null || site === null) return undefined;
    const key = keyOf(container, site);
    return this.modeOf(key) === undefined ? undefined : key;
  }

  /** Tab ID replaced by another (prerender swap). */
  moveTab(from: number, to: number): void {
    const on = this.on.get(from);
    const seen = this.seen.get(from);
    const coming = this.coming.get(from);
    this.on.delete(from);
    this.coming.delete(from);
    this.seen.delete(from);
    if (on !== undefined) this.on.set(to, on);
    if (seen) this.seen.set(to, seen);
    if (coming !== undefined) this.coming.set(to, coming);
    this.saveProgress();
  }

  /** When the rules want this session cleared; undefined: never (no such rule, "keep", or the rule's own container). */
  private modeOf(key: string): Exclude<SsoClear, "keep"> | undefined {
    const [container, site] = parts(key);
    const rule = findRule(this.deps.rules(), `https://${site}/`);
    return rule?.sso === "keep" || rule?.containerId === container
      ? undefined
      : rule?.sso;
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
    const coming = this.coming.get(tabId);
    if (
      coming !== undefined &&
      parts(coming)[0] !== this.deps.containerOf(tabId)
    ) {
      this.coming.delete(tabId);
      void this.settle(coming, "closed");
    }
    // The container it left may have no tab any more.
    for (const key of this.dirty) void this.settle(key, "elsewhere");
  }

  /** The tab closed. */
  closed(tabId: number): void {
    const seen = new Set(this.seen.get(tabId));
    const key = this.on.get(tabId);
    const coming = this.coming.get(tabId);
    if (coming !== undefined) seen.add(coming);
    this.on.delete(tabId);
    this.coming.delete(tabId);
    if (this.seen.delete(tabId)) this.saveProgress();
    for (const visited of key !== undefined ? new Set([...seen, key]) : seen)
      void this.settle(visited, "closed", tabId);
    // A container may have lost its last tab without ever having shown this provider in it.
    for (const other of this.dirty)
      if (!seen.has(other) && other !== key)
        void this.settle(other, "elsewhere", tabId);
  }

  private visitors(key: string): number {
    return [...this.on.values(), ...this.coming.values()].filter(
      (k) => k === key,
    ).length;
  }

  private cancel(key: string): void {
    this.due.delete(key);
    const timer = this.timers.get(key);
    if (timer === undefined) return;
    this.deps.clearTimer(timer);
    this.timers.delete(key);
    this.saveProgress();
  }

  /**
   * What the rule asks for now that `key` lost a visitor (`left`: the tab went elsewhere, `closed`: the tab closed;
   * `elsewhere`: some tab closed or moved, maybe the container's last one) or the worker started (`resumed`). `closing`
   * is the tab that is closing and still listed.
   */
  private async settle(
    key: string,
    event: "left" | "closed" | "elsewhere" | "resumed",
    closing?: number,
  ): Promise<void> {
    if (!this.dirty.has(key) || this.visitors(key) > 0) return;
    const mode = this.modeOf(key);
    if (mode === undefined) {
      // The rule no longer asks for anything: nothing is kept in mind for it.
      this.dirty.delete(key);
      return this.save();
    }
    const delay = ssoClearDelayMs(mode);
    if (delay !== null) {
      if (event === "elsewhere" || this.timers.has(key)) return;
      const now = this.deps.now();
      const at = this.due.get(key) ?? now + delay;
      this.due.set(key, at);
      this.saveProgress();
      this.timers.set(
        key,
        this.deps.setTimer(
          () => {
            this.timers.delete(key);
            this.due.delete(key);
            void this.clear(key);
          },
          Math.max(0, at - now),
        ),
      );
      return;
    }
    if (mode === "tab") {
      const tabStillHere = [...this.seen.values()].some((s) => s.has(key));
      if (event !== "left" && event !== "elsewhere" && !tabStillHere)
        await this.clear(key);
      return;
    }
    const open = this.deps.tabsOf(parts(key)[0]).filter((id) => id !== closing);
    if (event !== "left" && open.length === 0) await this.clear(key);
  }

  private async clear(key: string): Promise<void> {
    if (this.visitors(key) > 0) return;
    if (
      this.modeOf(key) !== undefined &&
      !(await this.deps.clearSite(...parts(key)))
    ) {
      if (this.visitors(key) > 0 || this.timers.has(key)) return;
      this.timers.set(
        key,
        this.deps.setTimer(() => {
          this.timers.delete(key);
          void this.clear(key);
        }, RETRY_MS),
      );
      return;
    }
    if (this.visitors(key) > 0) return; // someone came back meanwhile
    this.dirty.delete(key);
    await this.save();
    this.saveProgress();
  }

  private save(): Promise<void> {
    return this.deps.saveDirty([...this.dirty]);
  }

  private saveProgress(): void {
    void this.deps.saveProgress({
      seen: [...this.seen].map(([tabId, keys]) => [tabId, [...keys]]),
      due: [...this.due],
    });
  }
}
