import { describe, expect, it } from "vitest";

import { MemoryStorageArea } from "../engine/storage/storage-area";
import { readSortMode, SORT_MODE_KEY, writeSortMode } from "./sort-store";

describe("sort store", () => {
  it("defaults to created, keeps a choice, and the default is stored as nothing", async () => {
    const area = new MemoryStorageArea();
    expect(await readSortMode(area)).toBe("created");
    await writeSortMode(area, "recent");
    expect(await readSortMode(area)).toBe("recent");
    expect(area.data.get(SORT_MODE_KEY)).toBe("recent");
    await writeSortMode(area, "created");
    expect(area.data.has(SORT_MODE_KEY)).toBe(false);
  });

  it("refuses an unknown mode and ignores a damaged stored value", async () => {
    const area = new MemoryStorageArea();
    await expect(writeSortMode(area, "newest")).rejects.toThrow();
    await area.set({ [SORT_MODE_KEY]: "bogus" });
    expect(await readSortMode(area)).toBe("created");
  });
});
