import { describe, expect, it, vi } from "vitest";

import type { Container } from "../core";
import {
  ContextMenu,
  createMenuClickHandler,
  MENU_ITEM_PREFIX,
  MENU_PARENT_ID,
  type MenuClickDeps,
  menuTitle,
} from "./context-menu";
import { createLogger } from "./log";

const box = (id: string, name: string, createdAt = 1): Container => ({
  id,
  name,
  color: "blue",
  createdAt,
});

/** A fake `chrome.contextMenus`: callback API, async like Chrome, `duplicate id` like Chrome, an optional failing id. */
function fakeMenus(options: { failId?: string } = {}) {
  const items: Array<Record<string, unknown>> = [];
  const runtime: { lastError?: { message: string } } = {};
  const calls: string[] = [];
  let active = 0;
  let maxActive = 0;
  const later = (fn: () => void) => {
    active++;
    maxActive = Math.max(maxActive, active);
    setTimeout(() => {
      fn();
      active--;
    }, 1);
  };
  const menus = {
    removeAll: (cb: () => void) => {
      calls.push("removeAll");
      later(() => {
        items.length = 0;
        cb();
      });
    },
    create: (props: Record<string, unknown>, cb?: () => void) => {
      calls.push(`create:${String(props.id)}`);
      later(() => {
        if (items.some((i) => i.id === props.id))
          runtime.lastError = {
            message: `Cannot create item with duplicate id ${String(props.id)}`,
          };
        else if (props.id === options.failId)
          runtime.lastError = { message: "boom" };
        else items.push(props);
        cb?.();
        delete runtime.lastError;
      });
      return props.id;
    },
  };
  return { menus, runtime, items, calls, maxActive: () => maxActive };
}

describe("menu titles", () => {
  it("& becomes && (Chrome reads & as an access key)", () => {
    expect(menuTitle("R&D")).toBe("R&&D");
    expect(menuTitle("a&&b")).toBe("a&&&&b");
    expect(menuTitle("plain")).toBe("plain");
  });
});

describe("ContextMenu.rebuild", () => {
  it("a parent item for links to http(s) and one child per container, A–Z, ids with the prefix", async () => {
    const f = fakeMenus();
    const menu = new ContextMenu(f.menus, f.runtime, createLogger());
    await menu.rebuild([
      box("c3", "zeta", 1),
      box("c1", "Alpha & Co", 3),
      box("c2", "alpha & co", 2),
      box("c4", "beta", 4),
    ]);
    expect(f.items[0]).toMatchObject({
      id: MENU_PARENT_ID,
      title: "Open link in container",
      contexts: ["link"],
      targetUrlPatterns: ["http://*/*", "https://*/*"],
    });
    const children = f.items.slice(1);
    expect(children.map((i) => i.id)).toEqual([
      `${MENU_ITEM_PREFIX}c2`, // same name apart from case: the older first
      `${MENU_ITEM_PREFIX}c1`,
      `${MENU_ITEM_PREFIX}c4`,
      `${MENU_ITEM_PREFIX}c3`,
    ]);
    expect(children.map((i) => i.title)).toEqual([
      "alpha && co",
      "Alpha && Co",
      "beta",
      "zeta",
    ]);
    expect(children.every((i) => i.parentId === MENU_PARENT_ID)).toBe(true);
    expect(children.every((i) => (i.contexts as string[])[0] === "link")).toBe(
      true,
    );
  });

  it("no containers: no menu at all, and a menu left from before is removed", async () => {
    const f = fakeMenus();
    const menu = new ContextMenu(f.menus, f.runtime, createLogger());
    await menu.rebuild([box("a", "A")]);
    expect(f.items.length).toBe(2);
    await menu.rebuild([]);
    expect(f.items).toEqual([]);
  });

  it("rebuilds run one at a time, so quick rebuilds never hit a duplicate id", async () => {
    const f = fakeMenus();
    const log = createLogger();
    const menu = new ContextMenu(f.menus, f.runtime, log);
    const done = [
      menu.rebuild([box("a", "A")]),
      menu.rebuild([box("a", "A"), box("b", "B")]),
      menu.rebuild([box("a", "A"), box("b", "B"), box("c", "C")]),
    ];
    await Promise.all(done);
    expect(f.maxActive()).toBe(1);
    expect(f.items.map((i) => i.id)).toEqual([
      MENU_PARENT_ID,
      `${MENU_ITEM_PREFIX}a`,
      `${MENU_ITEM_PREFIX}b`,
      `${MENU_ITEM_PREFIX}c`,
    ]);
    expect(log.entries().filter((e) => e.level !== "info")).toEqual([]);
  });

  it("a failing item is logged (runtime.lastError is read) and the others still appear", async () => {
    const f = fakeMenus({ failId: `${MENU_ITEM_PREFIX}b` });
    const log = createLogger();
    const menu = new ContextMenu(f.menus, f.runtime, log);
    await menu.rebuild([box("a", "A"), box("b", "B"), box("c", "C")]);
    expect(f.items.map((i) => i.id)).toEqual([
      MENU_PARENT_ID,
      `${MENU_ITEM_PREFIX}a`,
      `${MENU_ITEM_PREFIX}c`,
    ]);
    expect(
      log
        .entries()
        .some((e) => e.level === "warn" && /boom/.test(String(e.data))),
    ).toBe(true);
    // The chain survives a failure: the next rebuild works.
    await menu.rebuild([box("a", "A")]);
    expect(f.items.length).toBe(2);
  });

  it("a throwing API is logged, not thrown", async () => {
    const log = createLogger();
    const menu = new ContextMenu(
      {
        removeAll: () => {
          throw new Error("no contextMenus");
        },
        create: () => undefined,
      },
      {},
      log,
    );
    await expect(menu.rebuild([box("a", "A")])).resolves.toBeUndefined();
    expect(log.entries().some((e) => e.level === "warn")).toBe(true);
  });
});

describe("menu click handler", () => {
  const setup = (overrides: Partial<MenuClickDeps> = {}) => {
    const open = vi.fn(async () => 77);
    const markSite = vi.fn();
    const log = createLogger();
    const deps: MenuClickDeps = {
      ready: async () => {},
      container: (id) => (id === "c1" ? box("c1", "Work") : undefined),
      open,
      markSite,
      log,
      ...overrides,
    };
    return { handle: createMenuClickHandler(deps), open, markSite, log };
  };
  const info = (extra: Record<string, unknown> = {}) => ({
    menuItemId: `${MENU_ITEM_PREFIX}c1`,
    linkUrl: "https://shop.example.com/cart?x=1",
    ...extra,
  });
  const tab = { id: 5, windowId: 9, index: 3 };

  it("opens the link in a background tab next to the source tab", async () => {
    const { handle, open } = setup();
    await handle(info(), tab);
    expect(open).toHaveBeenCalledTimes(1);
    const [url, id, options] = open.mock.calls[0] as unknown as [
      string,
      string,
      Record<string, unknown>,
    ];
    expect(url).toBe("https://shop.example.com/cart?x=1");
    expect(id).toBe("c1");
    expect(options).toMatchObject({ active: false, windowId: 9, index: 4 });
    expect(options).not.toHaveProperty("openerTabId");
    expect(typeof options.onAssigned).toBe("function");
  });

  it.each([
    "https://shop.example.com/cart?x=1",
    "https://l.facebook.com/l.php?u=https%3A%2F%2Fshop.example.com%2F&h=AT0",
  ])(
    "onAssigned marks the site %s leads to for the new tab (the choice wins over domain rules)",
    async (linkUrl) => {
      const { handle, open, markSite } = setup();
      await handle(info({ linkUrl }), tab);
      const options = (
        open.mock.calls[0] as unknown as [
          string,
          string,
          { onAssigned(id: number): void },
        ]
      )[2];
      expect(markSite).not.toHaveBeenCalled();
      options.onAssigned(77);
      expect(markSite).toHaveBeenCalledWith(77, "c1", "example.com");
    },
  );

  it("without markSite the link still opens", async () => {
    const { handle, open } = setup({ markSite: undefined });
    await handle(info(), tab);
    const options = (
      open.mock.calls[0] as unknown as [
        string,
        string,
        { onAssigned(id: number): void },
      ]
    )[2];
    expect(() => options.onAssigned(77)).not.toThrow();
    expect(open).toHaveBeenCalled();
  });

  it("ignores ids that are not ours, an unknown container, a missing or non-http(s) link, and incognito tabs", async () => {
    const { handle, open, log } = setup();
    await handle(info({ menuItemId: "other:c1" }), tab);
    await handle(info({ menuItemId: MENU_PARENT_ID }), tab);
    await handle(info({ menuItemId: undefined }), tab);
    await handle(info({ menuItemId: `${MENU_ITEM_PREFIX}nope` }), tab);
    await handle(info({ linkUrl: undefined }), tab);
    await handle(info({ linkUrl: "javascript:alert(1)" }), tab);
    await handle(info({ linkUrl: "file:///etc/passwd" }), tab);
    await handle(info({ linkUrl: "chrome://settings" }), tab);
    await handle(info(), { ...tab, incognito: true });
    expect(open).not.toHaveBeenCalled();
    expect(log.entries().filter((e) => e.level !== "info")).toEqual([]);
  });

  it("without a tab the link opens with the default placement", async () => {
    const { handle, open } = setup();
    await handle(info(), undefined);
    const options = (
      open.mock.calls[0] as unknown as [string, string, Record<string, unknown>]
    )[2];
    expect(options).toMatchObject({ active: false });
    expect(options).not.toHaveProperty("windowId");
    expect(options).not.toHaveProperty("index");
  });

  it("waits for ready before looking at anything", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { handle, open } = setup({ ready: () => gate });
    const done = handle(info(), tab);
    await Promise.resolve();
    expect(open).not.toHaveBeenCalled();
    release();
    await done;
    expect(open).toHaveBeenCalled();
  });

  it("a failure (e.g. the rule budget) is logged and nothing is thrown", async () => {
    const { handle, log } = setup({
      open: async () => {
        throw new Error("rule budget is full");
      },
    });
    await expect(handle(info(), tab)).resolves.toBeUndefined();
    const warn = log.entries().find((e) => e.level === "warn");
    expect(String(warn?.data)).toMatch(/rule budget/);
  });
});
