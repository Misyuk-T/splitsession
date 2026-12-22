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
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly area: StorageAreaLike) {}

  async load(): Promise<void> {
    const stored = (await this.area.get(WINDOW_LINKS_KEY))[WINDOW_LINKS_KEY];
    if (Array.isArray(stored))
      this.links.push(...(stored as Array<[number, number]>));
  }

  add(opener: number, opened: number): void {
    this.links.push([opener, opened]);
    this.persist();
  }

  has(tabId: number): boolean {
    return this.links.some((link) => link.includes(tabId));
  }

  forget(tabId: number): void {
    if (!this.has(tabId)) return;
    this.links = this.links.filter((link) => !link.includes(tabId));
    this.persist();
  }

  private persist(): void {
    const snapshot = [...this.links];
    this.writing = this.writing
      .then(() => this.area.set({ [WINDOW_LINKS_KEY]: snapshot }))
      .catch(() => {});
  }
}
