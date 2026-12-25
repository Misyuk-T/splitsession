import { sleep } from "../core";

/** Chrome refuses tab/group edits while the user is dragging a tab in the tab strip. */
export function isDragRefusal(error: unknown): boolean {
  return /cannot be edited|dragging/i.test(
    String((error as Error)?.message ?? error),
  );
}

export interface DragRetryOptions {
  /** Total attempts before rethrowing the last drag-refusal error. */
  attempts?: number;
  /** Delay between attempts in milliseconds. */
  delayMs?: number;
  /** Replaceable timer for unit tests (defaults to `sleep`). */
  delay?: (ms: number) => Promise<void>;
}

/** Retries `action` while Chrome refuses tab edits during a drag; other errors rethrow immediately. */
export async function retryWhileDragging<T>(
  action: () => Promise<T>,
  options: DragRetryOptions = {},
): Promise<T> {
  const { attempts = 80, delayMs = 250, delay = sleep } = options;
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await action();
    } catch (error) {
      last = error;
      if (!isDragRefusal(error)) throw error;
      await delay(delayMs);
    }
  }
  throw last;
}

/** Only retry a lookup for this newly created ID. Never repeat assignment or tab creation. */
export async function waitForNewTab<T>(
  id: number,
  get: () => Promise<T>,
  delay: (ms: number) => Promise<void> = sleep,
): Promise<T> {
  const waits = [25, 50, 100, 200, 400, 800];
  for (const ms of waits) {
    try {
      return await get();
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      if (
        message !== `No tab with id: ${id}.` &&
        message !== `No tab with id: ${id}`
      )
        throw error;
      await delay(ms);
    }
  }
  return get();
}
