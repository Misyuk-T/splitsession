import { DEFAULT_SORT_MODE, isSortMode, type SortMode } from "../core";
import type { StorageAreaLike } from "../engine/storage/storage-area";

/**
 * `chrome.storage.local` key of the popup's container order. Its own key and not a `Settings` field: the settings are
 * boolean-only and every settings write is broadcast to the content scripts, which have no use for a UI preference.
 */
export const SORT_MODE_KEY = "popupSortMode";

export async function readSortMode(area: StorageAreaLike): Promise<SortMode> {
  try {
    const stored = (await area.get(SORT_MODE_KEY))[SORT_MODE_KEY];
    return isSortMode(stored) ? stored : DEFAULT_SORT_MODE;
  } catch {
    return DEFAULT_SORT_MODE;
  }
}

export async function writeSortMode(
  area: StorageAreaLike,
  raw: unknown,
): Promise<SortMode> {
  if (!isSortMode(raw))
    throw new Error(`sort mode must be one of: created, name, recent`);
  if (raw === DEFAULT_SORT_MODE) await area.remove(SORT_MODE_KEY);
  else await area.set({ [SORT_MODE_KEY]: raw });
  return raw;
}
