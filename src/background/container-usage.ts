import type { ContainerId } from "../core";
import type { StorageAreaLike } from "../engine/storage/storage-area";

/**
 * `chrome.storage.local` key of the "last used" times, `{ [containerId]: epoch ms }`. Its own key, not a field of
 * `Container`: the export format (`EXPORT_VERSION`) does not change and the times are never exported.
 */
export const LAST_USED_KEY = "containerLastUsed";
/** At most one storage write per this long; the changes in between go out together, at the end of the wait. */
export const LAST_USED_WRITE_MS = 30_000;

/**
 * When each container was last used (a tab of it became the active tab of a focused window, or a tab was put into it),
 * for the popup's "Recently used" order. The map lives in memory; writes are throttled: the first change after a quiet
 * time is written at once, the changes of the next 30 s share one trailing write. `runtime.onSuspend` is not relied on
 * (it is not guaranteed to run), so a worker stopped inside the wait loses at most the last 30 s of changes.
 */
export class ContainerUsage {
  private readonly times = new Map<ContainerId, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastWriteAt = -Infinity;
  private dirty = false;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly area: StorageAreaLike,
    private readonly now: () => number = Date.now,
    private readonly onError: (error: unknown) => void = () => {},
  ) {}

  /** Reads the stored times; a change made before the load is newer and wins. Entries of containers `keep` rejects are dropped. */
  async load(keep?: (id: ContainerId) => boolean): Promise<void> {
    let stored: unknown;
    try {
      stored = (await this.area.get(LAST_USED_KEY))[LAST_USED_KEY];
    } catch (error) {
      this.onError(error);
      return;
    }
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return;
    let pruned = false;
    for (const [id, at] of Object.entries(stored)) {
      if (typeof at !== "number" || !Number.isFinite(at)) continue;
      if (keep && !keep(id)) {
        pruned = true;
        continue;
      }
      if (!this.times.has(id)) this.times.set(id, at);
    }
    if (pruned) this.dirty = true;
  }

  get(id: ContainerId): number | undefined {
    return this.times.get(id);
  }

  /** The container was used just now. */
  touch(id: ContainerId): void {
    this.times.set(id, this.now());
    this.dirty = true;
    this.schedule();
  }

  /** The container is gone: its entry goes, and the change is written at once (deleting is rare). */
  drop(id: ContainerId): void {
    if (!this.times.delete(id)) return;
    this.dirty = true;
    void this.flush();
  }

  /** Writes what changed, now (tests; a clean shutdown path). */
  flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    return this.write();
  }

  private schedule(): void {
    if (this.timer !== null) return; // a trailing write is already waiting and will carry this change too
    const wait = this.lastWriteAt + LAST_USED_WRITE_MS - this.now();
    if (wait <= 0) {
      void this.write();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.write();
    }, wait);
  }

  private write(): Promise<void> {
    if (!this.dirty) return this.writing;
    this.dirty = false;
    this.lastWriteAt = this.now();
    const snapshot = Object.fromEntries(this.times);
    // One write at a time, in order, so an older snapshot never lands after a newer one.
    this.writing = this.writing.then(() =>
      this.area.set({ [LAST_USED_KEY]: snapshot }).catch(this.onError),
    );
    return this.writing;
  }
}
