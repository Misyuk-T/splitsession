import { describe, expect, it, vi } from "vitest";

import { waitForNewTab } from "./tab-retry";

describe("Codex new tab lookup", () => {
  it("waits for the exact tab and stops immediately on success", async () => {
    const get = vi
      .fn()
      .mockRejectedValueOnce(new Error("No tab with id: 42."))
      .mockRejectedValueOnce(new Error("No tab with id: 42"))
      .mockResolvedValue({ id: 42 });
    const delay = vi.fn(async () => {});
    expect(await waitForNewTab(42, get, delay)).toEqual({
      id: 42,
    });
    expect(get).toHaveBeenCalledTimes(3);
    expect(delay).toHaveBeenCalledTimes(2);
  });
  it.each(["Permission denied", "No tab with id: 1234."])(
    "does not retry %s",
    async (message) => {
      const get = vi.fn().mockRejectedValue(new Error(message));
      const delay = vi.fn(async () => {});
      await expect(waitForNewTab(123, get, delay)).rejects.toThrow(message);
      expect(get).toHaveBeenCalledTimes(1);
      expect(delay).not.toHaveBeenCalled();
    },
  );
  it("gives up if the tab is gone", async () => {
    const get = vi.fn().mockRejectedValue(new Error("No tab with id: 123."));
    const delay = vi.fn(async (_ms: number) => {});
    await expect(waitForNewTab(123, get, delay)).rejects.toThrow(
      "No tab with id: 123.",
    );
    expect(get).toHaveBeenCalledTimes(7);
    expect(delay.mock.calls.reduce((sum, [ms]) => sum + ms, 0)).toBeLessThan(
      2000,
    );
  });
});
