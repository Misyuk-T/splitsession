import { describe, expect, it } from "vitest";

import { CookieJar } from "../../core";
import { StaleNavigationDetector } from "../../engine/capture/stale-detector";
import { handleContentMessage } from "./content-messages";
import { CookieCapture } from "./cookie-capture";
import type { WebRequestDetails } from "./types";
import { senderTopLevelSite } from "./urls";

const TAB = 7;
const CID = "c1";
const HOST = "https://shop.example.com";

/** CookieCapture with a real jar and detector; rules, tabs and browser calls are stubs. */
function setup({
  activeAgoMs = 60_000,
  readyPromise,
  now = () => Date.now(),
}: {
  activeAgoMs?: number;
  readyPromise?: Promise<void>;
  now?: () => number;
} = {}) {
  const jar = new CookieJar();
  const navigations: string[] = [];
  const rec = {
    containerId: CID,
    activeSince: now() - activeAgoMs,
    topLevelSite: "https://example.com",
  };
  const tabs = {
    get: (tabId: number) => (tabId === TAB ? rec : undefined),
    tabsOf: () => [TAB],
  };
  const detector = new StaleNavigationDetector({
    containerOf: (tabId) => (tabId === TAB ? CID : undefined),
    now,
  });
  const capture = new CookieCapture({
    b: {
      tabs: {
        update: async (_id: number, { url }: { url: string }) => {
          navigations.push(url);
        },
        sendMessage: async () => {},
      },
    },
    ready: () => readyPromise ?? Promise.resolve(),
    tabs,
    containers: { jar: () => jar, touchJar: () => {} },
    log: () => {},
    prepareNavigation: async () => {},
    rules: { invalidate: async () => {}, sync: async () => {} },
    detector,
    now,
  } as never);
  let seq = 0;
  /** One main-frame hop: the send (with the Cookie header it carried), then its response. */
  const hop = async (
    path: string,
    sentCookie: string | null,
    setCookies: string[],
    { method = "GET", status = 200, requestId = `r${++seq}` } = {},
  ) => {
    const base: WebRequestDetails = {
      requestId,
      url: `${HOST}${path}`,
      method,
      tabId: TAB,
      type: "main_frame",
      frameId: 0,
      timeStamp: now(),
    };
    capture.noteSend({
      ...base,
      requestHeaders: sentCookie ? [{ name: "Cookie", value: sentCookie }] : [],
    });
    capture.noteResponse({
      ...base,
      timeStamp: now(),
      statusCode: status,
      responseHeaders: setCookies.map((value) => ({
        name: "Set-Cookie",
        value,
      })),
    });
    await new Promise((r) => setTimeout(r, 0));
  };
  const values = (name: string) =>
    jar
      .all()
      .filter((c) => c.name === name)
      .map((c) => `${c.hostOnly ? "host" : "domain"}:${c.value}`);
  return {
    capture,
    jar,
    hop,
    values,
    navigations,
    rec,
    tabs,
    base: (path: string, requestId: string) =>
      ({
        requestId,
        url: `${HOST}${path}`,
        method: "GET",
        tabId: TAB,
        type: "main_frame",
        frameId: 0,
        timeStamp: now(),
      }) as WebRequestDetails,
  };
}

describe("CookieCapture: a stale hop's answer and the cookie it missed", () => {
  it("Drupal: the hop after the login redirect went out without the session; its anonymous session is not imported", async () => {
    const { hop, values } = setup();
    const cookie = "path=/; domain=.shop.example.com; secure; HttpOnly";
    await hop("/user/login", null, [`SSESS=login; ${cookie}`], {
      method: "POST",
      status: 303,
      requestId: "login",
    });
    await hop("/user/1?check_logged_in=1", null, [`SSESS=anon; ${cookie}`], {
      status: 302,
      requestId: "login",
    });
    expect(values("SSESS")).toEqual(["domain:login"]);
  });

  it("a rotation answered to a request carrying the current value is imported (A -> B, then B -> C)", async () => {
    const { hop, values } = setup();
    await hop("/a", null, ["sid=A; Path=/"]);
    await hop("/b", "sid=A", ["sid=B; Path=/"]);
    await hop("/c", "sid=B", ["sid=C; Path=/"]);
    expect(values("sid")).toEqual(["host:C"]);
  });

  it("a logout answered to a request carrying the current value deletes the cookie", async () => {
    const { hop, values } = setup();
    await hop("/a", null, ["sid=A; Path=/"]);
    await hop("/b", "sid=A", ["sid=B; Path=/"]);
    await hop("/logout", "sid=B", ["sid=; Max-Age=0; Path=/"]);
    expect(values("sid")).toEqual([]);
  });

  it("a host-only cookie deleted beside a Domain cookie of the same name: a request carrying only the Domain one is fresh", async () => {
    const { hop, values } = setup();
    await hop("/a", null, [
      "sid=d1; Path=/; Domain=shop.example.com",
      "sid=h1; Path=/",
    ]);
    await hop("/b", "sid=d1; sid=h1", ["sid=; Max-Age=0; Path=/"]);
    expect(values("sid")).toEqual(["domain:d1"]);
    await hop("/c", "sid=d1", ["sid=h2; Path=/"]);
    expect(values("sid").sort()).toEqual(["domain:d1", "host:h2"]);
  });
});

describe("CookieCapture: right after the tab's assignment", () => {
  const MS = "esctx=1; Path=/";

  it("a Set-Cookie is imported when the jar rotated the sent values while the response was on its way", async () => {
    const { capture, jar, base, values } = setup({ activeAgoMs: 200 });
    await jar.setFromHeader("buid=A; Path=/", {
      url: `${HOST}/`,
      now: Date.now(),
    });
    const details = base("/a", "ms1");
    capture.noteSend({
      ...details,
      requestHeaders: [{ name: "Cookie", value: "buid=A" }],
    });
    await new Promise((r) => setTimeout(r, 0));
    // Another response of the same page rotates buid before this one arrives.
    jar.setFromHeader("buid=B; Path=/", { url: `${HOST}/`, now: Date.now() });
    capture.noteResponse({
      ...details,
      timeStamp: Date.now(),
      statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: MS }],
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(values("esctx")).toEqual(["host:1"]);
  });

  it("a request that carried a pair the container never had is still ignored", async () => {
    const { capture, base, values } = setup({ activeAgoMs: 200 });
    const details = base("/a", "ms2");
    capture.noteSend({
      ...details,
      requestHeaders: [{ name: "Cookie", value: "profile=secret" }],
    });
    await new Promise((r) => setTimeout(r, 0));
    capture.noteResponse({
      ...details,
      timeStamp: Date.now(),
      statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: MS }],
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(values("esctx")).toEqual([]);
  });
});

describe("CookieCapture: top-level site of a content script's message right after a cross-site navigation", () => {
  // The tab record still says example.com (onCommitted has not moved it); the page is on shop.example.org.
  const origin = "https://shop.example.org";
  const top = { frameId: 0, origin } as never;
  const frame = { frameId: 3, origin } as never;
  const partitioned = "pk=1; Path=/; Secure; Partitioned";

  it("a top frame's write and snapshot use its own site; a frame's use the tab record", async () => {
    const { capture, jar } = setup();
    const a = await capture.cookieWrite(TAB, top, partitioned, "/", Date.now());
    expect(jar.all().map((c) => c.partitionKey)).toEqual([
      "https://example.org",
    ]);
    expect(a.ok && a.cookies?.map((c) => c.name)).toEqual(["pk"]);

    const b = await capture.cookieWrite(
      TAB,
      frame,
      "fk=1; Path=/; Secure; Partitioned",
      "/",
      Date.now(),
    );
    expect(b.ok).toBe(true);
    expect(jar.all().find((c) => c.name === "fk")?.partitionKey).toBe(
      "https://example.com",
    );
    // The snapshot of the frame sees the partitioned cookie of the tab's recorded site only.
    expect(
      capture
        .siteSnapshot(CID, "shop.example.org", "https://example.com")
        .map((c) => c.name),
    ).toEqual(["fk"]);
  });

  it("senderTopLevelSite: top frame -> own site (full PSL), frame or unknown origin -> the recorded one", () => {
    const rec = "https://example.com";
    expect(senderTopLevelSite({ frameId: 0, origin } as never, rec)).toBe(
      "https://example.org",
    );
    expect(senderTopLevelSite({ frameId: 3, origin } as never, rec)).toBe(rec);
    expect(senderTopLevelSite({ frameId: 0 } as never, rec)).toBe(rec);
  });
});

describe("CookieCapture: pre-assignment XHR, untracked provenance, rotation, and quarantine", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("rejects a pre-assignment XHR sent before activeSince even when it arrives after assignment", async () => {
    let clock = 10_000;
    const { capture, rec, values } = setup({ now: () => clock });
    rec.activeSince = 10_500;
    const xhr: WebRequestDetails = {
      requestId: "xhr-pre",
      url: `${HOST}/api/session`,
      method: "POST",
      tabId: TAB,
      type: "xmlhttprequest",
      frameId: 0,
      timeStamp: 10_100,
    };
    capture.noteSend({
      ...xhr,
      requestHeaders: [{ name: "Cookie", value: "who=real" }],
    });
    clock = 10_800;
    capture.noteResponse({
      ...xhr,
      timeStamp: 10_800,
      statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: "who=real; Path=/" }],
    });
    await flush();
    expect(values("who")).toEqual([]);
  });

  it("rejects a post-assignment XHR during ASSIGNMENT_LAG_MS carrying a foreign cookie", async () => {
    const clock = 20_000;
    const { capture, jar, rec, values } = setup({ now: () => clock });
    rec.activeSince = 20_000;
    jar.setFromHeader("who=alice; Path=/", { url: `${HOST}/`, now: clock });
    const xhr: WebRequestDetails = {
      requestId: "xhr-lag",
      url: `${HOST}/api/me`,
      method: "GET",
      tabId: TAB,
      type: "xmlhttprequest",
      frameId: 0,
      timeStamp: 20_200,
    };
    capture.noteSend({
      ...xhr,
      requestHeaders: [{ name: "Cookie", value: "who=real" }],
    });
    await flush();
    capture.noteResponse({
      ...xhr,
      timeStamp: 20_400,
      statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: "who=real; Path=/" }],
    });
    await flush();
    expect(values("who")).toEqual(["host:alice"]);
  });

  it("rejects untracked responses (send === undefined) for tabs assigned in this worker, even 10 s later", async () => {
    let clock = 30_000;
    const { capture, jar, rec, values } = setup({ now: () => clock });
    // Assigned after workerStartedAt (30_000)
    rec.activeSince = 30_100;
    jar.setFromHeader("who=alice; Path=/", { url: `${HOST}/`, now: clock });
    clock = 40_500;
    capture.noteResponse({
      requestId: "untracked-late",
      url: `${HOST}/api/refresh`,
      method: "POST",
      tabId: TAB,
      type: "xmlhttprequest",
      frameId: 0,
      timeStamp: clock,
      statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: "who=real; Path=/" }],
    });
    await flush();
    expect(values("who")).toEqual(["host:alice"]);
  });

  it("accepts untracked responses for steady-state tabs assigned before worker start (worker eviction)", async () => {
    const clock = 50_000;
    const { capture, rec, values } = setup({
      activeAgoMs: 10_000,
      now: () => clock,
    });
    expect(rec.activeSince).toBe(40_000);
    capture.noteResponse({
      requestId: "eviction-ok",
      url: `${HOST}/api/refresh`,
      method: "POST",
      tabId: TAB,
      type: "xmlhttprequest",
      frameId: 0,
      timeStamp: clock,
      statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: "who=alice; Path=/" }],
    });
    await flush();
    expect(values("who")).toEqual(["host:alice"]);
  });

  it("accepts recently rotated cookie values during ASSIGNMENT_LAG_MS (both harvest and document.cookie)", async () => {
    let clock = 60_000;
    const { capture, jar, hop, values, rec } = setup({
      activeAgoMs: 0,
      now: () => clock,
    });
    rec.activeSince = 60_000;
    jar.setFromHeader("sid=A; Path=/", { url: `${HOST}/`, now: clock });
    await hop("/rotate", "sid=A", ["sid=B; Path=/"], { requestId: "rot1" });
    expect(values("sid")).toEqual(["host:B"]);
    // XHR still carries sid=A inside ASSIGNMENT_LAG_MS
    clock = 60_200;
    const xhr: WebRequestDetails = {
      requestId: "xhr-old-rot",
      url: `${HOST}/api/after`,
      method: "GET",
      tabId: TAB,
      type: "xmlhttprequest",
      frameId: 0,
      timeStamp: clock,
    };
    capture.noteSend({
      ...xhr,
      requestHeaders: [{ name: "Cookie", value: "sid=A" }],
    });
    await flush();
    capture.noteResponse({
      ...xhr,
      timeStamp: 60_300,
      statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: "sid=C; Path=/" }],
    });
    await flush();
    expect(values("sid")).toEqual(["host:C"]);
    // Rotate via document.cookie write (sid=C -> sid=D)
    clock = 60_400;
    await capture.cookieWrite(
      TAB,
      { frameId: 0, origin: HOST } as never,
      "sid=D; Path=/",
      "/",
      clock,
    );
    expect(values("sid")).toEqual(["host:D"]);
    const xhr2: WebRequestDetails = {
      requestId: "xhr-old-docrot",
      url: `${HOST}/api/after2`,
      method: "GET",
      tabId: TAB,
      type: "xmlhttprequest",
      frameId: 0,
      timeStamp: 60_500,
    };
    capture.noteSend({
      ...xhr2,
      requestHeaders: [{ name: "Cookie", value: "sid=C" }],
    });
    await flush();
    capture.noteResponse({
      ...xhr2,
      timeStamp: 60_600,
      statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: "sid=E; Path=/" }],
    });
    await flush();
    expect(values("sid")).toEqual(["host:E"]);
  });

  it("quarantine blocks post-assignment XHR (even after lift), pre-quarantine redirects, and cookieWrite until verified commit", async () => {
    const clock = 70_000;
    const { capture, jar, rec, values } = setup({
      activeAgoMs: 0,
      now: () => clock,
    });
    rec.activeSince = 70_000;
    jar.setFromHeader("who=alice; Path=/", { url: `${HOST}/`, now: clock });

    // Pre-quarantine in-flight request
    const preReq: WebRequestDetails = {
      requestId: "pre-inflight",
      url: `${HOST}/start`,
      method: "GET",
      tabId: TAB,
      type: "xmlhttprequest",
      frameId: 0,
      timeStamp: 69_900,
    };
    capture.noteSend({
      ...preReq,
      requestHeaders: [{ name: "Cookie", value: "who=alice" }],
    });

    capture.quarantine(TAB, CID);
    expect(capture.isQuarantined(TAB)).toBe(true);
    expect(capture.isQuarantineAwaitingReload(TAB)).toBe(true);

    // Old document writes document.cookie while quarantined
    const writeRes = await capture.cookieWrite(
      TAB,
      { frameId: 0, origin: HOST } as never,
      "who=real; Path=/",
      "/",
      70_050,
    );
    expect(writeRes).toEqual({ ok: false });
    expect(values("who")).toEqual(["host:alice"]);

    // Old document fires XHR carrying container cookie during quarantine
    const oldXhr: WebRequestDetails = {
      requestId: "old-xhr",
      url: `${HOST}/login-token`,
      method: "POST",
      tabId: TAB,
      type: "xmlhttprequest",
      frameId: 0,
      timeStamp: 70_100,
    };
    capture.noteSend({
      ...oldXhr,
      requestHeaders: [{ name: "Cookie", value: "who=alice" }],
    });

    // Recovery reload starts
    capture.markQuarantineReload(TAB, 70_200);
    const reloadReq: WebRequestDetails = {
      requestId: "reload-1",
      url: `${HOST}/home`,
      method: "GET",
      tabId: TAB,
      type: "main_frame",
      frameId: 0,
      timeStamp: 70_250,
    };
    capture.noteSend({
      ...reloadReq,
      requestHeaders: [{ name: "Cookie", value: "who=alice" }],
    });
    expect(capture.isQuarantineAwaitingReload(TAB)).toBe(false);

    // Premature commit (before non-redirect response) does NOT lift quarantine
    capture.noteMainFrameCommitted(TAB, `${HOST}/home`, 70_260);
    expect(capture.isQuarantined(TAB)).toBe(true);

    // Non-redirect response arrives
    capture.noteResponse({
      ...reloadReq,
      timeStamp: 70_300,
      statusCode: 200,
      responseHeaders: [],
    });
    // Wrong URL commit does NOT lift quarantine
    capture.noteMainFrameCommitted(TAB, `${HOST}/wrong`, 70_310);
    expect(capture.isQuarantined(TAB)).toBe(true);

    // Matching commit lifts quarantine
    capture.noteMainFrameCommitted(TAB, `${HOST}/home#tab`, 70_320);
    expect(capture.isQuarantined(TAB)).toBe(false);

    // Delayed old-document XHR response arrives AFTER quarantine lifted: still rejected
    capture.noteResponse({
      ...oldXhr,
      timeStamp: 71_000,
      statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: "who=real; Path=/" }],
    });
    // Pre-quarantine in-flight request redirects after quarantine lifted: still distrusted
    capture.noteSend({
      ...preReq,
      url: `${HOST}/redirected`,
      timeStamp: 71_100,
      requestHeaders: [{ name: "Cookie", value: "who=alice" }],
    });
    capture.noteResponse({
      ...preReq,
      url: `${HOST}/redirected`,
      timeStamp: 71_150,
      statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: "who=real; Path=/" }],
    });
    await flush();
    expect(values("who")).toEqual(["host:alice"]);
  });

  it("handleContentMessage synchronously rejects queued facet/cookie-write before ready() resolves", async () => {
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((r) => {
      resolveReady = r;
    });
    const { capture, tabs, values } = setup({ readyPromise });
    capture.quarantine(TAB, CID);
    const queued = handleContentMessage(
      {
        ready: () => readyPromise,
        capture,
        tabs,
      } as never,
      { type: "facet/cookie-write", value: "who=real; Path=/", path: "/" },
      { tab: { id: TAB }, frameId: 0, origin: HOST } as never,
    );
    // Lift quarantine before ready resolves
    capture.clearQuarantine(TAB);
    resolveReady();
    expect(await queued).toEqual({ ok: false });
    expect(values("who")).toEqual([]);
  });

  it("untrusted redirect hop revokes allowedRequestId, and a 204 reload can be replaced by a newer validated reload", async () => {
    const clock = 80_000;
    const { capture, jar, rec } = setup({
      activeAgoMs: 0,
      now: () => clock,
    });
    rec.activeSince = 80_000;
    jar.setFromHeader("who=alice; Path=/", { url: `${HOST}/`, now: clock });
    capture.quarantine(TAB, CID);
    capture.markQuarantineReload(TAB, 80_100);

    // Hop 1 valid
    const r1: WebRequestDetails = {
      requestId: "r-redir",
      url: `${HOST}/start`,
      method: "GET",
      tabId: TAB,
      type: "main_frame",
      frameId: 0,
      timeStamp: 80_150,
    };
    capture.noteSend({
      ...r1,
      requestHeaders: [{ name: "Cookie", value: "who=alice" }],
    });
    expect(capture.isQuarantineAwaitingReload(TAB)).toBe(false);

    // Hop 2 carries foreign cookie -> revokes allowedRequestId
    capture.noteSend({
      ...r1,
      url: `${HOST}/bad-hop`,
      timeStamp: 80_200,
      requestHeaders: [{ name: "Cookie", value: "who=real" }],
    });
    expect(capture.isQuarantineAwaitingReload(TAB)).toBe(true);
    expect(capture.isQuarantined(TAB)).toBe(true);

    // New reload finishes with 204 (no commit)
    const r2: WebRequestDetails = {
      requestId: "r-204",
      url: `${HOST}/download`,
      method: "GET",
      tabId: TAB,
      type: "main_frame",
      frameId: 0,
      timeStamp: 80_300,
    };
    capture.noteSend({
      ...r2,
      requestHeaders: [{ name: "Cookie", value: "who=alice" }],
    });
    capture.noteResponse({
      ...r2,
      timeStamp: 80_350,
      statusCode: 204,
      responseHeaders: [],
    });
    expect(capture.isQuarantined(TAB)).toBe(true);

    // Newer validated reload replaces r-204 and resets responseReceived / committedUrl
    const r3: WebRequestDetails = {
      requestId: "r-final",
      url: `${HOST}/home`,
      method: "GET",
      tabId: TAB,
      type: "main_frame",
      frameId: 0,
      timeStamp: 80_400,
    };
    capture.noteSend({
      ...r3,
      requestHeaders: [{ name: "Cookie", value: "who=alice" }],
    });
    // Old /download URL commit must NOT lift quarantine after replacement
    capture.noteMainFrameCommitted(TAB, `${HOST}/download`, 80_410);
    expect(capture.isQuarantined(TAB)).toBe(true);

    capture.noteResponse({
      ...r3,
      timeStamp: 80_450,
      statusCode: 200,
      responseHeaders: [],
    });
    capture.noteMainFrameCommitted(TAB, `${HOST}/home`, 80_460);
    expect(capture.isQuarantined(TAB)).toBe(false);
  });

  it("quarantine survives worker eviction so delayed pre-reload responses stay rejected", async () => {
    const store = new Map<string, unknown>();
    const session = {
      get: async (keys: string | string[]) =>
        Object.fromEntries(
          (Array.isArray(keys) ? keys : [keys])
            .filter((k) => store.has(k))
            .map((k) => [k, store.get(k)]),
        ),
      set: async (items: Record<string, unknown>) =>
        void Object.entries(items).forEach(([k, v]) =>
          store.set(k, structuredClone(v)),
        ),
      remove: async (keys: string | string[]) =>
        void (Array.isArray(keys) ? keys : [keys]).forEach((k) =>
          store.delete(k),
        ),
    };
    const jar = new CookieJar();
    const rec = {
      containerId: CID,
      activeSince: 1_000,
      topLevelSite: "https://example.com",
    };
    const makeCapture = (clock: number) =>
      new CookieCapture({
        b: {
          tabs: {
            update: async () => {},
            sendMessage: async () => {},
          },
        },
        ready: async () => {},
        tabs: {
          get: (tabId: number) => (tabId === TAB ? rec : undefined),
          tabsOf: () => [TAB],
        },
        containers: { jar: () => jar, touchJar: () => {} },
        log: () => {},
        prepareNavigation: async () => {},
        rules: { invalidate: async () => {}, sync: async () => {} },
        detector: new StaleNavigationDetector({
          containerOf: (tabId) => (tabId === TAB ? CID : undefined),
          now: () => clock,
        }),
        session: session as never,
        now: () => clock,
      } as never);

    const worker1 = makeCapture(1_000);
    jar.setFromHeader("who=alice; Path=/", { url: `${HOST}/`, now: 1_000 });
    worker1.quarantine(TAB, CID);
    await flush();

    // Simulate worker eviction: fresh CookieCapture instance started after activeSince
    const worker2 = makeCapture(5_000);
    await worker2.load();
    expect(worker2.isQuarantined(TAB)).toBe(true);

    worker2.noteResponse({
      requestId: "delayed-from-w1",
      url: `${HOST}/api/refresh`,
      method: "POST",
      tabId: TAB,
      type: "xmlhttprequest",
      frameId: 0,
      timeStamp: 5_100,
      statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: "who=real; Path=/" }],
    });
    await flush();
    expect(
      jar
        .all()
        .filter((c) => c.name === "who")
        .map((c) => c.value),
    ).toEqual(["alice"]);
  });

  it("early events waking an evicted worker are queued until load() completes (blocks poison and lifts on valid reload)", async () => {
    const store = new Map<string, unknown>();
    const session = {
      get: async (keys: string | string[]) =>
        Object.fromEntries(
          (Array.isArray(keys) ? keys : [keys])
            .filter((k) => store.has(k))
            .map((k) => [k, store.get(k)]),
        ),
      set: async (items: Record<string, unknown>) =>
        void Object.entries(items).forEach(([k, v]) =>
          store.set(k, structuredClone(v)),
        ),
      remove: async (keys: string | string[]) =>
        void (Array.isArray(keys) ? keys : [keys]).forEach((k) =>
          store.delete(k),
        ),
    };
    const jar = new CookieJar();
    const rec = {
      containerId: CID,
      activeSince: 1_000,
      topLevelSite: "https://example.com",
    };
    const makeCapture = (clock: number, readyPromise: Promise<void>) =>
      new CookieCapture({
        b: {
          tabs: {
            update: async () => {},
            sendMessage: async () => {},
          },
        },
        ready: () => readyPromise,
        tabs: {
          get: (tabId: number) => (tabId === TAB ? rec : undefined),
          tabsOf: () => [TAB],
        },
        containers: { jar: () => jar, touchJar: () => {} },
        log: () => {},
        prepareNavigation: async () => {},
        rules: { invalidate: async () => {}, sync: async () => {} },
        detector: new StaleNavigationDetector({
          containerOf: (tabId) => (tabId === TAB ? CID : undefined),
          now: () => clock,
        }),
        session: session as never,
        now: () => clock,
      } as never);

    // Worker 1 quarantined TAB and started its recovery reload at 1_200
    const worker1 = makeCapture(1_000, Promise.resolve());
    jar.setFromHeader("who=alice; Path=/", { url: `${HOST}/`, now: 1_000 });
    worker1.quarantine(TAB, CID);
    worker1.markQuarantineReload(TAB, 1_200);
    await flush();

    // Case A: delayed poison response wakes worker 2 BEFORE load() and BEFORE ready resolves
    let resolveReadyA!: () => void;
    const readyA = new Promise<void>((r) => {
      resolveReadyA = r;
    });
    const worker2 = makeCapture(5_000, readyA);
    worker2.noteResponse({
      requestId: "wake-poison",
      url: `${HOST}/api/refresh`,
      method: "POST",
      tabId: TAB,
      type: "xmlhttprequest",
      frameId: 0,
      timeStamp: 5_100,
      statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: "who=real; Path=/" }],
    });
    await worker2.load();
    resolveReadyA();
    await flush();
    expect(worker2.isQuarantined(TAB)).toBe(true);
    expect(
      jar
        .all()
        .filter((c) => c.name === "who")
        .map((c) => c.value),
    ).toEqual(["alice"]);

    // Case B: valid reload (send -> response -> commit) wakes worker 3 BEFORE load()
    let resolveReadyB!: () => void;
    const readyB = new Promise<void>((r) => {
      resolveReadyB = r;
    });
    const worker3 = makeCapture(6_000, readyB);
    const wakeReload: WebRequestDetails = {
      requestId: "wake-reload",
      url: `${HOST}/home`,
      method: "GET",
      tabId: TAB,
      type: "main_frame",
      frameId: 0,
      timeStamp: 6_100,
    };
    worker3.noteSend({
      ...wakeReload,
      requestHeaders: [{ name: "Cookie", value: "who=alice" }],
    });
    worker3.noteResponse({
      ...wakeReload,
      timeStamp: 6_200,
      statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: "csrf=1; Path=/" }],
    });
    worker3.noteMainFrameCommitted(TAB, `${HOST}/home`, 6_300);
    await worker3.load();
    resolveReadyB();
    await flush();
    expect(worker3.isQuarantined(TAB)).toBe(false);
    expect(
      jar
        .all()
        .filter((c) => c.name === "csrf")
        .map((c) => c.value),
    ).toEqual(["1"]);

    // Case C: old facet/cookie-write arrives before a full valid reload wakes worker 4 before load()
    let resolveReadyC!: () => void;
    const readyC = new Promise<void>((r) => {
      resolveReadyC = r;
    });
    const worker4 = makeCapture(7_000, readyC);
    worker4.quarantine(TAB, CID);
    worker4.markQuarantineReload(TAB, 7_200);
    // Simulate eviction with persisted quarantine on a fresh instance
    const worker4Wake = makeCapture(7_500, readyC);
    const oldWrite = handleContentMessage(
      {
        ready: () => readyC,
        capture: worker4Wake,
        tabs: { get: () => rec },
      } as never,
      { type: "facet/cookie-write", value: "who=real; Path=/", path: "/" },
      { tab: { id: TAB }, frameId: 0, origin: HOST } as never,
    );
    const wakeReload4: WebRequestDetails = {
      requestId: "wake-reload-4",
      url: `${HOST}/home`,
      method: "GET",
      tabId: TAB,
      type: "main_frame",
      frameId: 0,
      timeStamp: 7_600,
    };
    worker4Wake.noteSend({
      ...wakeReload4,
      requestHeaders: [{ name: "Cookie", value: "who=alice" }],
    });
    worker4Wake.noteResponse({
      ...wakeReload4,
      timeStamp: 7_700,
      statusCode: 200,
      responseHeaders: [],
    });
    worker4Wake.noteMainFrameCommitted(TAB, `${HOST}/home`, 7_800);
    const newWrite = handleContentMessage(
      {
        ready: () => readyC,
        capture: worker4Wake,
        tabs: { get: () => rec },
      } as never,
      { type: "facet/cookie-write", value: "after=ok; Path=/", path: "/" },
      { tab: { id: TAB }, frameId: 0, origin: HOST } as never,
    );
    await worker4Wake.load();
    resolveReadyC();
    expect(await oldWrite).toEqual({ ok: false });
    expect((await newWrite) as { ok: boolean }).toMatchObject({ ok: true });
    expect(worker4Wake.isQuarantined(TAB)).toBe(false);
    expect(
      jar
        .all()
        .filter((c) => c.name === "who")
        .map((c) => c.value),
    ).toEqual(["alice"]);
    expect(
      jar
        .all()
        .filter((c) => c.name === "after")
        .map((c) => c.value),
    ).toEqual(["ok"]);
  });
});
