import { describe, expect, it, vi } from "vitest";
import type { browser } from "wxt/browser";

import { Extras } from "./extras";
import { registerExtrasListeners } from "./extras-listeners";

/** What the listener makes of a committed main-frame navigation: `[byUser, redirected]`. */
function judged(transitionType: string, ...transitionQualifiers: string[]) {
  let committed: (details: unknown) => void = () => {};
  const event = { addListener: () => {} };
  const area = new Proxy({}, { get: () => event });
  const b = new Proxy(
    {
      webNavigation: {
        onBeforeNavigate: event,
        onCreatedNavigationTarget: event,
        onCommitted: {
          addListener: (fn: typeof committed) => (committed = fn),
        },
      },
    } as Record<string, unknown>,
    { get: (known, name: string) => known[name] ?? area },
  );
  const handleCommitted = vi.fn();
  registerExtrasListeners(
    { handleCommitted, handleTabRefresh: () => {} } as unknown as Extras,
    b as unknown as typeof browser,
  );
  committed({ tabId: 1, frameId: 0, transitionType, transitionQualifiers });
  return handleCommitted.mock.calls[0]?.slice(1);
}

describe("committed navigations", () => {
  it.each([
    "typed",
    "auto_bookmark",
    "generated",
    "keyword",
    "keyword_generated",
    "start_page",
  ])("%s is the user's", (type) => {
    expect(judged(type, "from_address_bar")).toEqual([true, false]);
    expect(judged(type, "server_redirect")).toEqual([true, true]);
  });

  it.each(["link", "form_submit", "reload", "auto_toplevel"])(
    "%s is not",
    (type) => expect(judged(type)).toEqual([false, false]),
  );

  it.each(["forward_back", "client_redirect"])(
    "a typed page reached by %s is not",
    (qualifier) => expect(judged("typed", qualifier)).toEqual([false, false]),
  );
});

describe("per-tab navigation serialisation", () => {
  it("runs handleCommitted after handleBeforeNavigate for the same tab when both arrive before ready", async () => {
    let releaseReady!: () => void;
    const ready = new Promise<void>((r) => (releaseReady = r));
    const order: string[] = [];
    const extras = {
      navQueue: new Map<number, Promise<void>>(),
      enqueueNav: (
        Extras.prototype as unknown as {
          enqueueNav(tabId: number, work: () => Promise<void>): Promise<void>;
        }
      ).enqueueNav,
      facet: { ready, log: vi.fn() },
      ready,
      engine: {
        handleBeforeNavigate: async () => {
          order.push("before:start");
          await new Promise((r) => setTimeout(r, 20));
          order.push("before:end");
        },
        handleCommitted: async () => {
          order.push("committed");
        },
        handleUserNavigation: async () => {},
      },
    };
    const details = { tabId: 7, frameId: 0, url: "https://example.test/" };
    const p1 = Extras.prototype.handleBeforeNavigate.call(extras, details);
    const p2 = Extras.prototype.handleCommitted.call(
      extras,
      details,
      false,
      false,
    );
    releaseReady();
    await Promise.all([p1, p2]);
    expect(order).toEqual(["before:start", "before:end", "committed"]);
    expect(extras.navQueue.size).toBe(0);
  });
});
