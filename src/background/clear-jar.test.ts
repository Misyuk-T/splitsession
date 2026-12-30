import { describe, expect, it, vi } from "vitest";

import { Facet } from "./facet";

describe("Facet.clearJar", () => {
  it("throws when active tab rule invalidation fails and retries on the next call even with an empty jar", async () => {
    const store = new Map<string, string>([["sid", "1"]]);
    const jar = {
      get size() {
        return store.size;
      },
      clear: vi.fn(() => store.clear()),
    };
    const touchJar = vi.fn();
    const invalidate = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const log = vi.fn();
    const fake = {
      ready: Promise.resolve(),
      containers: {
        get: () => ({ id: "work" }),
        jar: () => jar,
        touchJar,
      },
      tabs: {
        tabsOf: () => [7],
      },
      rules: { invalidate },
      log,
    };

    await expect(Facet.prototype.clearJar.call(fake, "work")).rejects.toThrow(
      /active tab rules/,
    );
    expect(jar.clear).toHaveBeenCalledTimes(1);
    expect(touchJar).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledTimes(1);

    // Retry when jar is already empty: must still retry invalidating active tab rules.
    await expect(Facet.prototype.clearJar.call(fake, "work")).resolves.toBe(0);
    expect(invalidate).toHaveBeenCalledTimes(2);
  });
});
