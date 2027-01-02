import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { groupTitle, RESTORE_STATE_KEY, windowSignature } from "../core";
import type { StorageAreaLike } from "../engine/storage/storage-area";
import { waitForStableTabs } from "./restore/stable-tabs";
import { urlOf } from "./restore/types";
import { type RestoreBrowser, type RestoreDeps, TabRestore } from "./restore";

const HELD = "chrome-extension://abc/held.html";
const U = (p: string) => `https://a.example.com/${p}`;

function area(): StorageAreaLike & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (keys: string | string[]) =>
      Object.fromEntries(
        (Array.isArray(keys) ? keys : [keys])
          .filter((k) => data.has(k))
          .map((k) => [k, data.get(k)]),
      ),
    set: async (items: Record<string, unknown>) =>
      void Object.entries(items).forEach(([k, v]) =>
        data.set(k, structuredClone(v)),
      ),
    remove: async (keys: string | string[]) =>
      void (Array.isArray(keys) ? keys : [keys]).forEach((k) => data.delete(k)),
  } as never;
}

function make(
  tabs: Array<{
    id: number;
    windowId: number;
    index: number;
    url: string;
    groupId?: number;
    status?: string;
    discarded?: boolean;
    splitViewId?: number;
  }>,
  groups: Array<{ id: number; title?: string }> = [],
) {
  const local = area();
  const session = area();
  const updates: Array<[number, string]> = [];
  const reloads: Array<[number, { bypassCache?: boolean } | undefined]> = [];
  const ungrouped: Array<number | number[]> = [];
  const held: number[][] = [];
  const quarantined: number[] = [];
  const clearedQuarantine: number[] = [];
  const markedReload: number[] = [];
  const watchedReload: number[] = [];
  const awaitingReload = new Set<number>();
  let assignImpl: (
    tabId: number,
    containerId: string,
  ) => Promise<number> = async () => Date.now();
  const b = {
    tabs: {
      query: async () => tabs.map((t) => ({ groupId: -1, ...t })),
      get: async (id: number) => ({
        groupId: -1,
        ...tabs.find((t) => t.id === id)!,
      }),
      reload: async (id: number, props?: { bypassCache?: boolean }) =>
        void reloads.push([id, props]),
      update: async (id: number, props: { url: string }) =>
        void updates.push([id, props.url]),
      ungroup: async (ids: number | number[]) => void ungrouped.push(ids),
    },
    tabGroups: { query: async () => groups },
    sessions: { getRecentlyClosed: async () => [] },
    webNavigation: { getFrame: async () => null },
    declarativeNetRequest: {
      getDynamicRules: async () => [],
      updateDynamicRules: async () => {},
    },
  } as unknown as RestoreBrowser;
  const deps: RestoreDeps = {
    b,
    local,
    session,
    log: Object.assign(() => {}, { entries: () => [] }) as never,
    containerTabs: () => [[2, "work"]],
    hasContainer: (id) => id === "work" || id === "home",
    isContainerTab: (id) => id === 2,
    assign: (id, cid) => assignImpl(id, cid),
    invalidate: async () => true,
    prepareNavigation: async () => {},
    quarantine: (id) => void quarantined.push(id),
    markQuarantineReload: (id) => void markedReload.push(id),
    clearQuarantine: (id) => void clearedQuarantine.push(id),
    isQuarantineAwaitingReload: (id) => awaitingReload.has(id),
    watchRestoreReload: (id) => void watchedReload.push(id),
    heldPage: HELD,
    heldChanged: (ids) => void held.push(ids),
  };
  return {
    restore: new TabRestore(deps),
    local,
    updates,
    reloads,
    ungrouped,
    held,
    tabs,
    groups,
    quarantined,
    clearedQuarantine,
    markedReload,
    watchedReload,
    awaitingReload,
    setAssign: (fn: typeof assignImpl) => {
      assignImpl = fn;
    },
  };
}

describe("TabRestore: the window snapshot follows a closed plain tab", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const windowsOf = (local: ReturnType<typeof area>) =>
    (
      local.data.get(RESTORE_STATE_KEY) as { windows: Array<{ sig: string }> }
    ).windows.map((w) => w.sig);

  it("a plain tab that closed is written within moments, so a quit right after leaves no stale signature", async () => {
    const tabs = [
      { id: 1, windowId: 1, index: 0, url: U("plain") },
      { id: 2, windowId: 1, index: 1, url: U("work") },
      { id: 3, windowId: 1, index: 2, url: U("other") },
    ];
    const { restore, local } = make(tabs);
    if (await restore.load(tabs, true)) await restore.startupPass();
    await restore.snapshot();
    expect(windowsOf(local)).toEqual([
      windowSignature([U("plain"), U("work"), U("other")]),
    ]);

    tabs.splice(0, 1); // the user closes the plain tab
    restore.tabRemoved(1, false);
    await vi.advanceTimersByTimeAsync(250);
    expect(windowsOf(local)).toEqual([
      windowSignature([U("work"), U("other")]),
    ]);
  });

  it("a closing window writes nothing for each of its tabs; a pending write is flushed on suspend", async () => {
    const tabs = [{ id: 2, windowId: 1, index: 0, url: U("work") }];
    const { restore, local } = make(tabs);
    if (await restore.load(tabs, true)) await restore.startupPass();
    await restore.snapshot();
    const writes = vi.spyOn(local, "set");
    restore.tabRemoved(9, true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writes).not.toHaveBeenCalled();
    restore.scheduleSnapshot();
    restore.flushPending();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toHaveBeenCalled();
  });

  it("a burst of changes is written at the latest half a second after its first", async () => {
    const tabs = [{ id: 2, windowId: 1, index: 0, url: U("work") }];
    const { restore, local } = make(tabs);
    if (await restore.load(tabs, true)) await restore.startupPass();
    await restore.snapshot();
    const writes = vi.spyOn(local, "set");
    for (let i = 0; i < 20; i++) {
      restore.scheduleSnapshot();
      await vi.advanceTimersByTimeAsync(60);
    }
    expect(writes).toHaveBeenCalled();
  });
});

describe("TabRestore 0.2.5: staged matching, marked groups, quarantine, and recovery", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("urlOf preserves held.html and prefers pendingUrl for about:blank", () => {
    expect(
      urlOf({
        windowId: 1,
        index: 0,
        url: `${HELD}?u=https%3A%2F%2Fa.example.com%2F`,
        pendingUrl: "https://a.example.com/",
      }),
    ).toBe(`${HELD}?u=https%3A%2F%2Fa.example.com%2F`);
    expect(
      urlOf({
        windowId: 1,
        index: 0,
        url: "about:blank",
        pendingUrl: U("next"),
      }),
    ).toBe(U("next"));
  });

  it("waitForStableTabs waits for empty group title to populate, bounded at 1 s", async () => {
    let calls = 0;
    const tabs = [{ id: 1, windowId: 1, index: 0, url: U("a"), groupId: 5 }];
    const p = waitForStableTabs(
      async () => tabs,
      async () => {
        calls++;
        return [{ id: 5, title: calls >= 6 ? groupTitle("Work", "work") : "" }];
      },
    );
    await vi.advanceTimersByTimeAsync(1_200);
    await p;
    expect(calls).toBeGreaterThanOrEqual(6);

    // Permanently empty unnamed group stops around 1 s (not full 3 s)
    let emptyCalls = 0;
    const p2 = waitForStableTabs(
      async () => tabs,
      async () => {
        emptyCalls++;
        return [{ id: 5, title: "" }];
      },
    );
    await vi.advanceTimersByTimeAsync(1_500);
    await p2;
    expect(emptyCalls).toBeLessThan(20);
  });

  it("two shifted tabs of the same container reload their current URL (neither jumps to the other's URL)", async () => {
    const tabs = [
      { id: 10, windowId: 1, index: 0, url: U("login"), groupId: 7 },
      { id: 11, windowId: 2, index: 0, url: U("login"), groupId: 8 },
    ];
    const groups = [
      { id: 7, title: groupTitle("Work", "work") },
      { id: 8, title: groupTitle("Work", "work") },
    ];
    const f = make(tabs, groups);
    f.local.data.set(RESTORE_STATE_KEY, {
      records: [
        { key: "r1", containerId: "work", url: U("acct/1"), at: 1 },
        { key: "r2", containerId: "work", url: U("acct/2"), at: 1 },
      ],
      windows: [],
    });
    expect(await f.restore.load(tabs, true)).toBe(true);
    const pass = f.restore.startupPass();
    await vi.advanceTimersByTimeAsync(1_000);
    await pass;
    expect(f.updates).toEqual([]);
    expect(f.reloads).toEqual([
      [10, { bypassCache: true }],
      [11, { bypassCache: true }],
    ]);
    expect(f.quarantined).toEqual([10, 11]);
    expect(f.markedReload).toEqual([10, 11]);
    expect(f.watchedReload).toEqual([10, 11]);
  });

  it("single shifted tab with unique prev URL redirects back to record.url, and failed assign does not claim record", async () => {
    const tabs = [
      { id: 10, windowId: 1, index: 0, url: U("login"), groupId: 7 },
      { id: 11, windowId: 2, index: 0, url: U("inbox"), groupId: 8 },
    ];
    const groups = [
      { id: 7, title: groupTitle("Work", "work") },
      { id: 8, title: groupTitle("Work", "work") },
    ];
    const f = make(tabs, groups);
    f.local.data.set(RESTORE_STATE_KEY, {
      records: [{ key: "r1", containerId: "work", url: U("inbox"), at: 1 }],
      windows: [],
    });
    // Fail assignment for tab 11 (exact group match in Stage 2) -> record stays unclaimed for Stage 3
    f.setAssign(async (id) => {
      if (id === 11) throw new Error("dnr limit");
      return Date.now();
    });
    expect(await f.restore.load(tabs, true)).toBe(true);
    const pass = f.restore.startupPass();
    await vi.advanceTimersByTimeAsync(1_000);
    await pass;
    expect(f.clearedQuarantine).toContain(11);
    expect(f.updates).toEqual([[10, U("inbox")]]);
  });

  it("window -> plain inside a misleading marked group ungroups the tab", async () => {
    const sig = windowSignature([U("a"), U("b")]);
    const tabs = [
      { id: 10, windowId: 1, index: 0, url: U("a"), groupId: -1 },
      { id: 11, windowId: 1, index: 1, url: U("b"), groupId: 7 },
    ];
    const groups = [{ id: 7, title: groupTitle("Work", "work") }];
    const f = make(tabs, groups);
    f.local.data.set(RESTORE_STATE_KEY, {
      records: [
        {
          key: "r1",
          containerId: "work",
          url: U("a"),
          windowSig: sig,
          pos: 0,
          at: 1,
        },
      ],
      windows: [{ sig, at: 1 }],
    });
    expect(await f.restore.load(tabs, true)).toBe(true);
    const pass = f.restore.startupPass();
    await vi.advanceTimersByTimeAsync(1_000);
    await pass;
    expect(f.ungrouped).toEqual([11]);
  });

  it("re-reads live tab after assign (unloaded -> loading triggers reload) and watchdog retries once", async () => {
    const tabs = [
      {
        id: 10,
        windowId: 1,
        index: 0,
        url: U("inbox"),
        groupId: 7,
        status: "unloaded",
      },
    ];
    const groups = [{ id: 7, title: groupTitle("Work", "work") }];
    const f = make(tabs, groups);
    f.local.data.set(RESTORE_STATE_KEY, {
      records: [{ key: "r1", containerId: "work", url: U("inbox"), at: 1 }],
      windows: [],
    });
    f.setAssign(async () => {
      tabs[0]!.status = "loading";
      f.awaitingReload.add(10);
      return Date.now();
    });
    expect(await f.restore.load(tabs, true)).toBe(true);
    const pass = f.restore.startupPass();
    await vi.advanceTimersByTimeAsync(1_000);
    await pass;
    expect(f.reloads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_600);
    expect(f.reloads).toHaveLength(2);
    f.awaitingReload.delete(10);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.reloads).toHaveLength(2);
  });

  it("isWaiting checks held only (never blocked), blocked clears on commit, and isPending tracks undecided tabs", async () => {
    const tabs = [{ id: 10, windowId: 1, index: 0, url: U("inbox") }];
    const f = make(tabs);
    f.local.data.set(RESTORE_STATE_KEY, {
      records: [{ key: "r1", containerId: "work", url: U("inbox"), at: 1 }],
      windows: [],
    });
    expect(await f.restore.load(tabs, true)).toBe(true);
    expect(f.restore.isPending(10)).toBe(true);
    expect(f.restore.isWaiting(10)).toBe(false);
    f.restore.requestFailed({
      tabId: 10,
      url: U("inbox"),
      type: "main_frame",
      error: "net::ERR_BLOCKED_BY_CLIENT",
    });
    expect(f.restore.isWaiting(10)).toBe(false);
    f.restore.tabCommitted(10, U("inbox"), undefined);
    expect(f.restore.isWaiting(10)).toBe(false);
  });

  it("blocked tab assigned during startup reloads only once (afterAssign does not double-reload)", async () => {
    const tabs = [{ id: 10, windowId: 1, index: 0, url: U("inbox") }];
    const f = make(tabs);
    f.local.data.set(RESTORE_STATE_KEY, {
      records: [{ key: "r1", containerId: "work", url: U("inbox"), at: 1 }],
      windows: [],
    });
    expect(await f.restore.load(tabs, true)).toBe(true);
    f.restore.requestFailed({
      tabId: 10,
      url: U("inbox"),
      type: "main_frame",
      error: "net::ERR_BLOCKED_BY_CLIENT",
    });
    // Put tab 10 in a marked group so it matches in Stage 2, and invoke afterAssign() inside assign like Assignments does.
    f.groups.push({ id: 7, title: groupTitle("Work", "work") });
    tabs[0] = { ...tabs[0]!, groupId: 7 } as (typeof tabs)[0];
    f.setAssign(async (id) => {
      f.restore.afterAssign(id);
      return Date.now();
    });
    const pass = f.restore.startupPass();
    await vi.advanceTimersByTimeAsync(1_000);
    await pass;
    expect(f.reloads).toEqual([[10, { bypassCache: true }]]);
  });

  it("Stage 3 does not steal an exact-URL prev record belonging to an ungrouped tab awaiting Stage 4", async () => {
    const tabs = [
      { id: 10, windowId: 1, index: 0, url: U("login"), groupId: 7 },
      { id: 11, windowId: 2, index: 0, url: U("inbox"), groupId: -1 },
    ];
    const groups = [{ id: 7, title: groupTitle("Work", "work") }];
    const f = make(tabs, groups);
    f.local.data.set(RESTORE_STATE_KEY, {
      records: [{ key: "r1", containerId: "work", url: U("inbox"), at: 1 }],
      windows: [],
    });
    expect(await f.restore.load(tabs, true)).toBe(true);
    const pass = f.restore.startupPass();
    await vi.advanceTimersByTimeAsync(1_000);
    await pass;
    // Marked tab 10 restores by reloading /login (does NOT steal /inbox); ungrouped tab 11 stays held for the user.
    expect(f.updates).toEqual([
      [11, `${HELD}?u=${encodeURIComponent(U("inbox"))}`],
    ]);
    expect(f.reloads).toEqual([[10, { bypassCache: true }]]);
    expect(f.restore.heldIds()).toEqual([11]);
  });

  it("Stage 3 claims an inGroup prev record so a plain ungrouped tab on the same URL is not falsely held", async () => {
    const tabs = [
      { id: 10, windowId: 1, index: 0, url: U("inbox"), groupId: -1 },
      { id: 11, windowId: 2, index: 0, url: U("shifted"), groupId: 7 },
    ];
    const groups = [{ id: 7, title: groupTitle("Work", "work") }];
    const f = make(tabs, groups);
    f.local.data.set(RESTORE_STATE_KEY, {
      records: [
        {
          key: "r1",
          containerId: "work",
          url: U("inbox"),
          inGroup: true,
          at: 1,
        },
      ],
      windows: [],
    });
    expect(await f.restore.load(tabs, true)).toBe(true);
    const pass = f.restore.startupPass();
    await vi.advanceTimersByTimeAsync(1_000);
    await pass;
    expect(f.restore.heldIds()).toEqual([]);
    expect(f.updates).toEqual([[11, U("inbox")]]);
  });
});
