import { describe, expect, it, vi } from "vitest";
import type { browser } from "wxt/browser";

import type { Extras } from "./extras";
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
