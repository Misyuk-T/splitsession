/** How the popup orders the containers (the user's choice, stored by `src/background/sort-store.ts`). */
export const SORT_MODES = ["created", "name", "recent"] as const;
export type SortMode = (typeof SORT_MODES)[number];
export const DEFAULT_SORT_MODE: SortMode = "created";

export const isSortMode = (value: unknown): value is SortMode =>
  typeof value === "string" &&
  (SORT_MODES as readonly string[]).includes(value);

export interface Sortable {
  name: string;
  createdAt: number;
  /** Epoch milliseconds of the last time the container was used; missing: never (`ContainerUsage`). */
  lastUsedAt?: number;
}

/** A–Z by name, ignoring case and accents; the same name twice (not possible today) falls back to age. */
export const compareByName = (a: Sortable, b: Sortable): number =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
  a.createdAt - b.createdAt;

/**
 * A new array in the wanted order. `created` keeps the list as it came (the order the containers were made in); `name`
 * is A–Z; `recent` puts the most recently used first, containers never used after all used ones, ties and never-used by age.
 */
export function sortContainers<T extends Sortable>(
  list: readonly T[],
  mode: SortMode,
): T[] {
  const copy = [...list];
  if (mode === "name") return copy.sort(compareByName);
  if (mode === "recent")
    return copy.sort((a, b) => {
      const used =
        (b.lastUsedAt !== undefined ? 1 : 0) -
        (a.lastUsedAt !== undefined ? 1 : 0);
      if (used !== 0) return used;
      return (
        (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.createdAt - b.createdAt
      );
    });
  return copy;
}
