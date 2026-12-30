import { describe, expect, it, vi } from "vitest";

import { Assignments, type AssignmentsDeps } from "./assignments";

const blank = { url: "about:blank", windowId: 1 };
const site = "https://a.test/";

function setup() {
  const get = vi.fn(
    async (): Promise<{
      url?: string;
      pendingUrl?: string;
      windowId?: number;
    }> => blank,
  );
  const set = vi.fn();
  const ensure = vi.fn();
  const release = vi.fn();
  const assignments = new Assignments({
    b: { tabs: { get } },
    containers: { get: () => ({}) },
    scripts: { hold: () => release, ensure },
    tabs: { get: () => undefined, set, update: vi.fn() },
    restore: { clearSync: () => false, afterAssign: vi.fn() },
    rules: { invalidate: async () => true, isInstalled: () => true },
    swPolicy: { noteContainerOrigin: vi.fn() },
    log: vi.fn(),
    events: { emit: vi.fn() },
  } as unknown as AssignmentsDeps);
  return { assignments, get, set, ensure, release };
}

describe("new tab assignment", () => {
  it.each([
    { url: site },
    { ...blank, pendingUrl: site },
    {},
    { url: "", pendingUrl: "about:blank" },
  ])(
    "rejects an unconfirmed blank tab after script registration (%j)",
    async (tab) => {
      const { assignments, get, set, ensure, release } = setup();
      ensure.mockImplementationOnce(() => {
        get.mockResolvedValue(tab);
      });
      await expect(assignments.assign(42, "work", true)).rejects.toThrow(
        "blank",
      );
      expect(get).toHaveBeenCalledTimes(1);
      expect(set).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    },
  );
  it("still allows deliberate placement of a loaded tab", async () => {
    const { assignments, get, set } = setup();
    get.mockResolvedValue({ url: site });
    await assignments.assign(42, "work");
    expect(set).toHaveBeenCalledTimes(1);
  });
  it("does not join an unchecked assignment when a blank tab is required", async () => {
    const { assignments, get } = setup();
    get.mockResolvedValue({ url: site });
    const first = assignments.assign(42, "work");
    const checked = assignments.assign(42, "work", true);
    await first;
    await expect(checked).rejects.toThrow("blank");
  });
  it.runIf(__OWL__)(
    "retries only the lookup and writes the checked tab once",
    async () => {
      const { assignments, get, set, ensure } = setup();
      get.mockRejectedValueOnce(new Error("No tab with id: 42."));
      await assignments.assign(42, "work", true);
      expect(get).toHaveBeenCalledTimes(2);
      expect(ensure).toHaveBeenCalledTimes(1);
      expect(set).toHaveBeenCalledExactlyOnceWith(
        42,
        expect.objectContaining({ url: "about:blank", windowId: 1 }),
      );
    },
  );
});

describe("unassign", () => {
  it("rolls back the tab record and throws without emitting when rule invalidation fails", async () => {
    const rec = { containerId: "work", url: site, windowId: 1, activeSince: 5 };
    const set = vi.fn();
    const del = vi.fn();
    const emit = vi.fn();
    const invalidate = vi.fn(async () => false);
    const assignments = new Assignments({
      b: { tabs: { get: vi.fn() } },
      containers: { get: () => ({}) },
      scripts: { hold: () => () => {}, ensure: vi.fn() },
      tabs: { get: () => rec, set, delete: del, update: vi.fn() },
      restore: { clearSync: () => false, afterAssign: vi.fn() },
      rules: { invalidate, isInstalled: () => true },
      swPolicy: { noteContainerOrigin: vi.fn() },
      log: vi.fn(),
      events: { emit },
    } as unknown as AssignmentsDeps);

    await expect(assignments.unassign(42)).rejects.toThrow(/remove/);
    expect(del).toHaveBeenCalledExactlyOnceWith(42);
    expect(set).toHaveBeenCalledExactlyOnceWith(42, rec);
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(emit).not.toHaveBeenCalled();
  });

  it("does not restore a closed tab record when rule invalidation fails", async () => {
    const rec = { containerId: "work", url: site, windowId: 1, activeSince: 5 };
    const set = vi.fn();
    const del = vi.fn();
    const emit = vi.fn();
    const log = vi.fn();
    const invalidate = vi.fn(async () => false);
    const assignments = new Assignments({
      b: { tabs: { get: vi.fn() } },
      containers: { get: () => ({}) },
      scripts: { hold: () => () => {}, ensure: vi.fn() },
      tabs: { get: () => rec, set, delete: del, update: vi.fn() },
      restore: { clearSync: () => false, afterAssign: vi.fn() },
      rules: { invalidate, isInstalled: () => true },
      swPolicy: { noteContainerOrigin: vi.fn() },
      log,
      events: { emit },
    } as unknown as AssignmentsDeps);

    await expect(
      assignments.unassign(42, { removed: true }),
    ).resolves.toBeUndefined();
    expect(del).toHaveBeenCalledExactlyOnceWith(42);
    expect(set).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({
      type: "tab-unassigned",
      tabId: 42,
      containerId: "work",
    });
  });
});
