import type { StorageAreaLike } from "../engine/storage/storage-area";

/** `chrome.storage.session` key. Survives service-worker restarts, cleared with the browser session (tab IDs too). */
export const WINDOW_LINKS_KEY = "windowLinks";

/**
 * Tabs a page opened from another tab, as far as Chrome reports it: either of the two may hold a reference to the
 * other's window (`window.opener`, the result of `window.open`), so neither may change its identity where it stands
 * while both are open.
 */
export class WindowLinks {
  private links: Array<[number, number]> = [];
  /** Tabs closed before the stored links were read; null once they have been. */
  private closedEarly: Set<number> | null = new Set();
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly area: StorageAreaLike) {}

  async load(): Promise<void> {
    const stored = (await this.area.get(WINDOW_LINKS_KEY))[WINDOW_LINKS_KEY];
    const closed = this.closedEarly;
    this.closedEarly = null;
    if (Array.isArray(stored))
      this.links.push(
        ...(stored as Array<[number, number]>).filter(
          (link) => !link.some((tabId) => closed?.has(tabId)),
        ),
      );
    this.persist();
  }

  add(opener: number, opened: number): void {
    this.links.push([opener, opened]);
    this.persist();
  }

  has(tabId: number): boolean {
    return this.links.some((link) => link.includes(tabId));
  }

  forget(tabId: number): void {
    this.closedEarly?.add(tabId);
    if (!this.has(tabId)) return;
    this.links = this.links.filter((link) => !link.includes(tabId));
    this.persist();
  }

  /** Waits for queued writes (tests). */
  flush(): Promise<void> {
    return this.writing;
  }

  /** Not before the stored links are read: the event that woke the worker comes first, and would overwrite them. */
  private persist(): void {
    if (this.closedEarly !== null) return;
    const snapshot = [...this.links];
    this.writing = this.writing
      .then(() => this.area.set({ [WINDOW_LINKS_KEY]: snapshot }))
      .catch(() => {});
  }
}
