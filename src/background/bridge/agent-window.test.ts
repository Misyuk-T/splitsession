import { describe, expect, it, vi } from "vitest";

import { MemoryStorageArea } from "../../engine/storage/storage-area";
import { AGENT_WINDOW_KEY, AgentWindow } from "./agent-window";
import { BridgeRouter } from "./router";

/** A browser with windows that can be closed by the "user". */
function browserWith() {
  const open = new Set<number>([1]); // the user's window
  let nextWindow = 100;
  let nextTab = 500;
  let lastFocused: number | null = 1;
  const tabsIn = new Map<number, number[]>([[1, [10]]]);
  const closedTabs = new Set<number>();
  const b = {
    windows: {
      get: vi.fn(async (id: number) => {
        if (!open.has(id)) throw new Error("No window with id");
        return { id, type: "normal" };
      }),
      create: vi.fn(async (props: { focused?: boolean; state?: string }) => {
        const id = nextWindow++;
        open.add(id);
        const first = nextTab++;
        tabsIn.set(id, [first]);
        return { id, type: "normal", tabs: [{ id: first }], ...props };
      }),
      getAll: vi.fn(async () => [...open].map((id) => ({ id }))),
      getLastFocused: vi.fn(async () => ({ id: lastFocused ?? undefined })),
      update: vi.fn(async () => ({})),
    },
    tabs: {
      query: vi.fn(async (q: { windowId?: number }) =>
        [...tabsIn.entries()]
          .filter(([w]) => q.windowId === undefined || w === q.windowId)
          .flatMap(([w, ids]) => ids.map((id) => ({ id, windowId: w }))),
      ),
      remove: vi.fn(async (id: number) => {
        for (const [w, ids] of tabsIn)
          tabsIn.set(
            w,
            ids.filter((x) => x !== id),
          );
      }),
      create: vi.fn(async (props: { windowId?: number; url?: string }) => {
        const id = nextTab++;
        const w = props.windowId ?? 1;
        tabsIn.set(w, [...(tabsIn.get(w) ?? []), id]);
        return { id, windowId: w, url: props.url, status: "complete" };
      }),
      get: vi.fn(async (id: number) => {
        if (closedTabs.has(id)) throw new Error("No tab with id");
        return {
          id,
          windowId: 1,
          url: "https://a.test/",
          title: "T",
          status: "complete",
        };
      }),
    },
    close: (id: number) => {
      open.delete(id);
      for (const tab of tabsIn.get(id) ?? []) closedTabs.add(tab);
    },
    focus: (id: number | null) => void (lastFocused = id),
    openWindow: (id: number) => void open.add(id),
    tabsIn,
  };
  return b;
}

function setup(enabled = true) {
  const b = browserWith();
  const area = new MemoryStorageArea();
  const flag = { on: enabled };
  const windowOf = new AgentWindow({
    b: b as never,
    area,
    enabled: () => flag.on,
  });
  return { b, area, flag, windowOf };
}

describe("AgentWindow.userWindow", () => {
  it("is the last-focused ordinary window when it is not the agents' window", async () => {
    const { b, windowOf } = setup();
    await windowOf.resolve(); // agents' window 100
    b.openWindow(2);
    b.focus(2);
    expect(await windowOf.userWindow()).toBe(2);
    expect(await windowOf.isAgentWindow(100)).toBe(true);
    expect(await windowOf.isAgentWindow(2)).toBe(false);
  });

  it("is the previous user window while the agents' window has the focus", async () => {
    const { b, windowOf } = setup();
    b.openWindow(2);
    await windowOf.noteFocus(1);
    await windowOf.noteFocus(2);
    const agents = (await windowOf.resolve())!;
    await windowOf.noteFocus(agents); // not remembered
    b.focus(agents);
    expect(await windowOf.userWindow()).toBe(2);
  });

  it("falls back to another ordinary window when there is no history", async () => {
    const { b, windowOf } = setup();
    const agents = (await windowOf.resolve())!;
    b.focus(agents);
    expect(await windowOf.userWindow()).toBe(1);
    b.close(1);
    expect(await windowOf.userWindow()).toBeUndefined();
  });
});

describe("AgentWindow", () => {
  it("makes an unfocused ordinary window on the first open and remembers it", async () => {
    const { b, area, windowOf } = setup();
    const id = await windowOf.resolve();
    expect(id).toBe(100);
    expect(b.windows.create).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "normal",
        state: "normal",
        focused: false,
      }),
    );
    expect((await area.get(AGENT_WINDOW_KEY))[AGENT_WINDOW_KEY]).toBe(100);
  });

  it("reuses the window while it exists", async () => {
    const { b, windowOf } = setup();
    const a = await windowOf.resolve();
    const c = await windowOf.resolve();
    expect(c).toBe(a);
    expect(b.windows.create).toHaveBeenCalledTimes(1);
  });

  it("makes a new window when the user closed it", async () => {
    const { b, windowOf } = setup();
    const first = await windowOf.resolve();
    b.close(first!);
    const second = await windowOf.resolve();
    expect(second).not.toBe(first);
    expect(b.windows.create).toHaveBeenCalledTimes(2);
  });

  it("finds the window again after the worker restarted (the ID is in session storage)", async () => {
    const { b, area, flag } = setup();
    const first = await new AgentWindow({
      b: b as never,
      area,
      enabled: () => flag.on,
    }).resolve();
    const restarted = new AgentWindow({
      b: b as never,
      area,
      enabled: () => flag.on,
    });
    expect(await restarted.resolve()).toBe(first);
    expect(b.windows.create).toHaveBeenCalledTimes(1);
  });

  it("two opens at once make one window", async () => {
    const { b, windowOf } = setup();
    const [x, y] = await Promise.all([windowOf.resolve(), windowOf.resolve()]);
    expect(x).toBe(y);
    expect(b.windows.create).toHaveBeenCalledTimes(1);
  });

  it("with the setting off nothing is made and the current window is used", async () => {
    const { b, windowOf } = setup(false);
    expect(await windowOf.resolve()).toBeUndefined();
    expect(b.windows.create).not.toHaveBeenCalled();
  });

  it("an explicit windowId always wins, with the setting on or off", async () => {
    const { b, flag, windowOf } = setup();
    expect(await windowOf.resolve(7)).toBe(7);
    flag.on = false;
    expect(await windowOf.resolve(7)).toBe(7);
    expect(b.windows.create).not.toHaveBeenCalled();
  });

  it("falls back to the current window when no window can be made", async () => {
    const { b, windowOf } = setup();
    b.windows.create.mockRejectedValueOnce(new Error("no"));
    expect(await windowOf.resolve()).toBeUndefined();
  });

  it("closes the blank first tab once a real tab is in the window, and only then", async () => {
    const { b, windowOf } = setup();
    const id = await windowOf.resolve();
    await windowOf.opened(id);
    expect(b.tabs.remove).not.toHaveBeenCalled(); // still the only tab
    await b.tabs.create({ windowId: id });
    await windowOf.opened(id);
    expect(b.tabs.remove).toHaveBeenCalledTimes(1);
    expect(b.tabs.remove).toHaveBeenCalledWith(500);
    await windowOf.opened(id);
    expect(b.tabs.remove).toHaveBeenCalledTimes(1);
  });

  it("does not touch another window's tabs", async () => {
    const { b, windowOf } = setup();
    await windowOf.resolve();
    await windowOf.opened(1);
    await windowOf.opened(undefined);
    expect(b.tabs.remove).not.toHaveBeenCalled();
  });
});

describe("AgentWindow.open", () => {
  /** The user closes the agents' window (100) as the next tab is made in it. */
  async function closing() {
    const s = setup();
    await s.windowOf.resolve();
    const made: (number | undefined)[] = [];
    const create = (onFirst: () => void | Promise<never>) =>
      vi.fn(async (windowId: number | undefined) => {
        made.push(windowId);
        const { id } = await s.b.tabs.create({ windowId });
        if (made.length === 1) await onFirst();
        return id;
      });
    return { ...s, made, create };
  }
  const refuse = () => Promise.reject(new Error("No window with id: 100."));

  it("makes the tab in a new window when the closing one refuses it", async () => {
    const { b, made, create, windowOf } = await closing();
    // Chrome still finds the window for a moment after the refusal.
    b.windows.get
      .mockResolvedValueOnce({ id: 100, type: "normal" })
      .mockResolvedValueOnce({ id: 100, type: "normal" });
    const refused = create(() => {
      b.close(100);
      return refuse();
    });
    const tabId = await windowOf.open(undefined, refused);
    expect(made).toEqual([100, 101]);
    expect(b.tabsIn.get(101)).toEqual([tabId]); // and the blank tab is gone
  });

  it("makes the tab again when it went with the closing window", async () => {
    const { b, made, create, windowOf } = await closing();
    const tabId = await windowOf.open(
      undefined,
      create(() => b.close(100)),
    );
    expect(made).toEqual([100, 101]);
    expect(b.tabsIn.get(101)).toEqual([tabId]);
  });

  it("passes the error on when the window stays, or when the agent chose it", async () => {
    vi.useFakeTimers();
    try {
      const { b, made, create, windowOf } = await closing();
      const failed = expect(
        windowOf.open(undefined, create(refuse)),
      ).rejects.toThrow("No window with id");
      await vi.runAllTimersAsync();
      await failed;
      expect(made).toEqual([100]);

      made.length = 0;
      b.close(100);
      await expect(windowOf.open(100, create(refuse))).rejects.toThrow(
        "No window with id",
      );
      expect(made).toEqual([100]);
      expect(b.windows.create).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("open_tab and open_in_container with the agents' window", () => {
  function routed(enabled = true) {
    const { b, windowOf, flag } = setup(enabled);
    const facet = {
      ready: Promise.resolve(),
      listContainers: () => [
        { id: "c1", name: "Work", color: "blue", tabCount: 0 },
      ],
      containers: {
        resolve: (ref: string) =>
          ref === "Work" || ref === "c1"
            ? { id: "c1", name: "Work" }
            : undefined,
        get: () => undefined,
      },
      createContainer: vi.fn(),
      getTabContainer: () => null,
      prepareNavigation: vi.fn(async () => {}),
      openInContainer: vi.fn(async (..._a: unknown[]) => 99),
    };
    const router = new BridgeRouter({
      b: b as never,
      facet: facet as never,
      api: { assignTab: vi.fn() } as never,
      sleep: async () => {},
      agentWindow: windowOf,
    });
    return { router, b, facet, flag };
  }

  it.each([undefined, false, true])(
    "open_tab respects host placement with active=%s",
    async (active) => {
      const { router, b } = routed(false);
      const url = "https://a.test/";
      await router.run(
        "open_tab",
        { url, wait: false, ...(active === undefined ? {} : { active }) },
        {},
      );
      expect(b.tabs.create).toHaveBeenCalledExactlyOnceWith({
        url,
        active: __OWL__ || active === true,
      });
    },
  );

  it("open_tab lands in the agents' window, and the next one joins it", async () => {
    const { router, b } = routed();
    await router.run("open_tab", { url: "https://a.test/", wait: false }, {});
    await router.run("open_tab", { url: "https://b.test/", wait: false }, {});
    expect(b.tabs.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ windowId: 100 }),
    );
    expect(b.tabs.create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ windowId: 100 }),
    );
    expect(b.windows.create).toHaveBeenCalledTimes(1);
  });

  it("open_in_container opens in the agents' window", async () => {
    const { router, facet } = routed();
    await router.run(
      "open_in_container",
      { url: "https://a.test/", container: "Work", wait: false },
      {},
    );
    expect(facet.openInContainer).toHaveBeenCalledWith(
      "https://a.test/",
      "c1",
      { active: false, windowId: 100 },
    );
  });

  it("with the setting off the tab goes to the current window (no windowId)", async () => {
    const { router, b, facet } = routed(false);
    await router.run("open_tab", { url: "https://a.test/", wait: false }, {});
    expect(b.tabs.create.mock.calls[0]![0]).not.toHaveProperty("windowId");
    await router.run(
      "open_in_container",
      { url: "https://a.test/", container: "Work", wait: false },
      {},
    );
    expect(facet.openInContainer.mock.calls[0]![2]).not.toHaveProperty(
      "windowId",
    );
    expect(b.windows.create).not.toHaveBeenCalled();
  });

  /** The agent gets its answer at once; what the tool was doing goes on behind it. */
  async function switchedOff(run: Promise<unknown>) {
    await expect(run).rejects.toThrow("switched off");
    await new Promise((r) => setTimeout(r));
  }

  it("open_tab makes no new window when the agent is switched off as the window closes", async () => {
    const { router, b } = routed();
    const off = new AbortController();
    b.tabs.create.mockImplementationOnce(async () => {
      b.close(100);
      off.abort();
      throw new Error("No window with id: 100.");
    });
    await switchedOff(
      router.run(
        "open_tab",
        { url: "https://a.test/", wait: false },
        { signal: off.signal },
      ),
    );
    expect(b.tabs.create).toHaveBeenCalledTimes(1);
    expect(b.windows.create).toHaveBeenCalledTimes(1);
  });

  it("open_tab opens nothing when the agent is switched off while its window is made", async () => {
    const { router, b } = routed();
    const off = new AbortController();
    b.windows.create.mockImplementationOnce(async () => {
      off.abort();
      return { id: 1, type: "normal", tabs: [] };
    });
    await switchedOff(
      router.run(
        "open_tab",
        { url: "https://a.test/", wait: false },
        { signal: off.signal },
      ),
    );
    expect(b.tabs.create).not.toHaveBeenCalled();
  });

  it("an explicit windowId wins over the agents' window", async () => {
    const { router, b, facet } = routed();
    await router.run(
      "open_tab",
      { url: "https://a.test/", windowId: 1, wait: false },
      {},
    );
    expect(b.tabs.create).toHaveBeenCalledWith(
      expect.objectContaining({ windowId: 1 }),
    );
    await router.run(
      "open_in_container",
      { url: "https://a.test/", container: "Work", windowId: 1, wait: false },
      {},
    );
    expect(facet.openInContainer.mock.calls[0]![2]).toMatchObject({
      windowId: 1,
    });
    expect(b.windows.create).not.toHaveBeenCalled();
  });
});
