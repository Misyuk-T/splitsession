import { describe, expect, it } from "vitest";

import { DEFAULT_SORT_MODE, isSortMode, sortContainers } from "./sort";

const c = (name: string, createdAt: number, lastUsedAt?: number) => ({
  name,
  createdAt,
  ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
});
const names = (list: Array<{ name: string }>) => list.map((x) => x.name);

describe("sortContainers", () => {
  const list = [c("Work", 1, 50), c("alpha", 2), c("Zed", 3, 90), c("beta", 4)];

  it("created: keeps the order it came in, and does not touch the input", () => {
    const input = [...list];
    expect(names(sortContainers(input, "created"))).toEqual([
      "Work",
      "alpha",
      "Zed",
      "beta",
    ]);
    expect(sortContainers(input, "created")).not.toBe(input);
    expect(input).toEqual(list);
  });

  it("name: A–Z ignoring case and accents", () => {
    expect(names(sortContainers(list, "name"))).toEqual([
      "alpha",
      "beta",
      "Work",
      "Zed",
    ]);
    expect(
      names(sortContainers([c("Émile", 1), c("Eve", 2), c("adam", 3)], "name")),
    ).toEqual(["adam", "Émile", "Eve"]);
  });

  it("name: the same name sorts by age", () => {
    expect(
      names(sortContainers([c("A", 9), c("a", 3), c("b", 1)], "name")).join(),
    ).toBe("a,A,b");
  });

  it("recent: most recent first, never used after all used ones, then by age", () => {
    expect(names(sortContainers(list, "recent"))).toEqual([
      "Zed",
      "Work",
      "alpha",
      "beta",
    ]);
  });

  it("recent: equal times and never-used ones fall back to age; time 0 counts as used", () => {
    const tie = [
      c("late", 5, 10),
      c("early", 1, 10),
      c("zero", 2, 0),
      c("new", 3),
    ];
    expect(names(sortContainers(tie, "recent"))).toEqual([
      "early",
      "late",
      "zero",
      "new",
    ]);
  });

  it("an empty list stays empty", () => {
    expect(sortContainers([], "recent")).toEqual([]);
  });
});

describe("isSortMode", () => {
  it("accepts the three modes only", () => {
    for (const mode of ["created", "name", "recent"])
      expect(isSortMode(mode)).toBe(true);
    for (const bad of ["Name", "", null, undefined, 3, {}])
      expect(isSortMode(bad)).toBe(false);
    expect(DEFAULT_SORT_MODE).toBe("created");
  });
});
