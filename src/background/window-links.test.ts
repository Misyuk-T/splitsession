import { describe, expect, it } from "vitest";

import { MemoryStorageArea } from "../engine/storage/storage-area";
import { WINDOW_LINKS_KEY, WindowLinks } from "./window-links";

describe("WindowLinks", () => {
  it("keeps the stored links when the event that woke the worker comes before they are read", async () => {
    const area = new MemoryStorageArea();
    await area.set({
      [WINDOW_LINKS_KEY]: [
        [1, 2],
        [3, 4],
      ],
    });
    const links = new WindowLinks(area);
    links.add(5, 6);
    links.forget(3);
    await links.flush();
    await links.load();
    await links.flush();
    expect([1, 2, 5, 6].every((id) => links.has(id))).toBe(true);
    expect(links.has(4)).toBe(false);

    const next = new WindowLinks(area);
    await next.load();
    expect([1, 2, 5, 6].every((id) => next.has(id))).toBe(true);
    expect(next.has(4)).toBe(false);
  });
});
