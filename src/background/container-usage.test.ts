import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryStorageArea } from "../engine/storage/storage-area";
import {
  ContainerUsage,
  LAST_USED_KEY,
  LAST_USED_WRITE_MS,
} from "./container-usage";

describe("ContainerUsage", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => vi.useRealTimers());

  const make = () => {
    const area = new MemoryStorageArea();
    return { area, usage: new ContainerUsage(area) };
  };
  const stored = (area: MemoryStorageArea) => area.data.get(LAST_USED_KEY);

  it("the first change is written at once, later ones within 30 s share one trailing write", async () => {
    const { area, usage } = make();
    usage.touch("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(area.writes).toBe(1);
    expect(stored(area)).toEqual({ a: 1_000_000 });

    await vi.advanceTimersByTimeAsync(5_000);
    usage.touch("b");
    await vi.advanceTimersByTimeAsync(5_000);
    usage.touch("a");
    expect(usage.get("a")).toBe(1_010_000); // memory is always current
    expect(area.writes).toBe(1);

    await vi.advanceTimersByTimeAsync(LAST_USED_WRITE_MS);
    expect(area.writes).toBe(2);
    expect(stored(area)).toEqual({ a: 1_010_000, b: 1_005_000 });

    await vi.advanceTimersByTimeAsync(LAST_USED_WRITE_MS * 3);
    expect(area.writes).toBe(2); // nothing changed: nothing written
  });

  it("a change after a quiet time is written at once again", async () => {
    const { area, usage } = make();
    usage.touch("a");
    await vi.advanceTimersByTimeAsync(LAST_USED_WRITE_MS + 1);
    usage.touch("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(area.writes).toBe(2);
  });

  it("deleting a container drops its entry from memory and storage", async () => {
    const { area, usage } = make();
    usage.touch("a");
    usage.touch("b");
    await usage.flush();
    usage.drop("a");
    await usage.flush();
    expect(usage.get("a")).toBeUndefined();
    expect(stored(area)).toEqual({ b: 1_000_000 });
    const writes = area.writes;
    usage.drop("a"); // unknown: nothing to write
    await vi.advanceTimersByTimeAsync(0);
    expect(area.writes).toBe(writes);
  });

  it("flush writes the waiting change now and cancels the timer", async () => {
    const { area, usage } = make();
    usage.touch("a");
    await vi.advanceTimersByTimeAsync(1_000);
    usage.touch("b");
    await usage.flush();
    expect(stored(area)).toEqual({ a: 1_000_000, b: 1_001_000 });
    const writes = area.writes;
    await vi.advanceTimersByTimeAsync(LAST_USED_WRITE_MS * 2);
    expect(area.writes).toBe(writes);
  });

  it("load reads stored times, skips damaged and unknown entries, and a newer change wins", async () => {
    const area = new MemoryStorageArea();
    await area.set({
      [LAST_USED_KEY]: { a: 5, b: "x", gone: 7, c: 9, d: Number.NaN },
    });
    const usage = new ContainerUsage(area);
    usage.touch("c"); // before the load finished
    await usage.load((id) => id !== "gone");
    expect(usage.get("a")).toBe(5);
    expect(usage.get("b")).toBeUndefined();
    expect(usage.get("gone")).toBeUndefined();
    expect(usage.get("c")).toBe(1_000_000);
    await usage.flush();
    expect(stored(area)).toEqual({ a: 5, c: 1_000_000 });
  });

  it("a failing write is reported and does not stop later writes", async () => {
    const area = new MemoryStorageArea();
    const errors: unknown[] = [];
    const usage = new ContainerUsage(area, Date.now, (e) => errors.push(e));
    const set = area.set.bind(area);
    let fail = true;
    area.set = async (items) => {
      if (fail) throw new Error("quota");
      return set(items);
    };
    usage.touch("a");
    await usage.flush();
    expect(errors).toHaveLength(1);
    fail = false;
    usage.touch("b");
    await usage.flush();
    expect(stored(area)).toEqual({ a: 1_000_000, b: 1_000_000 });
  });
});
