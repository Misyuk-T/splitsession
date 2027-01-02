import type { Browser } from "wxt/browser";

import {
  beaconSiteOf,
  type ContainerId,
  type Cookie,
  cookieKey,
  type CookieSnapshotReply,
  deleteWhere,
  gateKey,
  hostnameOf,
  isSecureUrl,
  parseSetCookie,
  scriptVisibleCookies,
  sleep,
  type UpsertOutcome,
} from "../../core";
import { setCookieHeaders } from "../../engine/capture/headers";
import {
  type CookieChange,
  type MainFrameSend,
  parseCookieHeader,
  type Renavigation,
  type StaleNavigationDetector,
} from "../../engine/capture/stale-detector";
import {
  RecentCookieChanges,
  sameCookie,
} from "../../engine/capture/stale-response";
import type { SessionRuleManager } from "../../engine/dnr/session-rules";
import type { StorageAreaLike } from "../../engine/storage/storage-area";
import type { EngineCore, WebRequestDetails } from "./types";
import { senderOrigin, senderTopLevelSite, siteOfHttp } from "./urls";

export const QUARANTINE_SESSION_KEY = "cookieQuarantine";

type MessageSender = Browser.runtime.MessageSender;

/** How long after `updateSessionRules` resolved a request may still have been set up with the previous rules. */
const ASSIGNMENT_LAG_MS = 1_000;
const RECENT_JAR_VALUE_TTL_MS = ASSIGNMENT_LAG_MS * 2;
const MAX_RECENT_JAR_VALUES = 200;
const SETTLE_WAIT_MS = 60;
/** A re-navigation waits this long at most for its stale request to finish. */
const RENAVIGATE_WAIT_MS = 3_000;

interface SendRecord {
  tabId: number;
  sentAt: number;
  /** Cookie header actually sent (after DNR), null when none. */
  cookie: string | null;
  /**
   * Whether every pair of `cookie` was a container cookie when the request was sent (the jar rotates while the
   * response is on its way). Undefined while unknown (engine not ready, tab not registered yet): judged on harvest.
   */
  fromJar?: boolean;
  /** Immutable distrust flag set for pre-quarantine, quarantined, or untrusted redirect requests. */
  quarantined?: boolean;
}

interface QuarantineState {
  containerId: ContainerId;
  reloadStartedAt: number | null;
  allowedRequestId: string | null;
  allowedUrl: string | null;
  responseReceived: boolean;
  committedUrl: string | null;
}

const CHANGED: ReadonlySet<UpsertOutcome> = new Set([
  "added",
  "updated",
  "deleted",
]);
const toChange = (
  cookie: Cookie,
  outcome: UpsertOutcome,
  previous: Cookie | undefined,
): CookieChange => ({
  name: cookie.name,
  value: outcome === "deleted" ? null : cookie.value,
  previousValue: outcome === "deleted" ? previous?.value : undefined,
  domain: cookie.domain,
  hostOnly: cookie.hostOnly,
  secure: cookie.secure,
  partitioned: cookie.partitioned,
  sameSite: cookie.sameSite,
  path: cookie.path,
  partitionKey: cookie.partitionKey,
});
const cookieHeaderOf = (
  headers: WebRequestDetails["requestHeaders"],
): string | null =>
  headers?.find((h) => h.name.toLowerCase() === "cookie")?.value ?? null;

export interface CookieCaptureDeps extends EngineCore {
  rules: SessionRuleManager;
  detector: StaleNavigationDetector;
  session?: StorageAreaLike;
  now?: () => number;
}

/**
 * Cookie capture of container tabs: Set-Cookie of their responses and `document.cookie` writes of their pages go into
 * the container jar, the rules follow, navigations that raced the rules are repeated, and the pages' script-visible
 * cookies are refreshed. Also the fetch barrier the shim waits on (`settle`).
 */
export class CookieCapture {
  /** Main/sub-frame requests: last hop's send time, for trusting Set-Cookie. */
  private readonly sends = new Map<string, SendRecord>();
  /** Responses already harvested (onHeadersReceived and onBeforeRedirect both see a 302). */
  private readonly harvested = new Map<string, number>();
  /** Per tab: URLs of responses seen in the last seconds (fetch barrier). */
  private readonly recentResponses = new Map<
    number,
    Array<{ url: string; at: number }>
  >();

  /** Per container: Set-Cookie / document.cookie work still being applied. */
  private readonly pendingWork = new Map<ContainerId, Set<Promise<void>>>();
  /** Re-navigations waiting for their stale request to finish, by requestId. */
  private readonly deferredRenavs = new Map<
    string,
    { renav: Renavigation; timer: ReturnType<typeof setTimeout> }
  >();

  /** Jar changes whose rules may not have reached requests yet: a stale hop's answer must not overwrite them. */
  private readonly recentChanges = new RecentCookieChanges({
    lagMs: ASSIGNMENT_LAG_MS,
  });

  /** Post-assignment quarantine for tabs that may hold a live regular-profile document until a fresh reload commits. */
  private readonly quarantined = new Map<number, QuarantineState>();
  /** Recently replaced/deleted jar values so rotating cookies during `ASSIGNMENT_LAG_MS` are still recognized. */
  private readonly recentJarValues = new Map<
    ContainerId,
    Array<{ name: string; value: string; until: number }>
  >();

  private readonly now: () => number;
  private readonly workerStartedAt: number;
  private loaded: boolean;
  private earlyEvents: Array<() => void> = [];

  constructor(private readonly d: CookieCaptureDeps) {
    this.now = d.now ?? Date.now;
    this.workerStartedAt = this.now();
    this.loaded = !d.session;
  }

  // ---------------------------------------------------------------- quarantine

  /** Restores active quarantines after a service-worker eviction, then replays events that woke the worker. */
  async load(): Promise<void> {
    try {
      if (!this.d.session) return;
      const stored = (await this.d.session.get(QUARANTINE_SESSION_KEY))[
        QUARANTINE_SESSION_KEY
      ];
      if (!stored || typeof stored !== "object") return;
      let pruned = false;
      for (const [rawId, value] of Object.entries(
        stored as Record<string, unknown>,
      )) {
        const tabId = Number(rawId);
        if (!Number.isInteger(tabId) || !value || typeof value !== "object") {
          pruned = true;
          continue;
        }
        const q = value as Partial<QuarantineState>;
        const rec = this.d.tabs.get(tabId);
        if (
          !rec ||
          typeof q.containerId !== "string" ||
          rec.containerId !== q.containerId
        ) {
          pruned = true;
          continue;
        }
        // Request IDs from a previous worker have no SendRecord in memory: reset allowedRequestId so only a fresh
        // validated main-frame navigation can lift quarantine.
        this.quarantined.set(tabId, {
          containerId: q.containerId,
          reloadStartedAt:
            typeof q.reloadStartedAt === "number" ? q.reloadStartedAt : null,
          allowedRequestId: null,
          allowedUrl: null,
          responseReceived: false,
          committedUrl: null,
        });
      }
      if (pruned) this.persistQuarantine();
    } finally {
      this.loaded = true;
      const queued = this.earlyEvents;
      this.earlyEvents = [];
      for (const fn of queued) fn();
    }
  }

  private persistQuarantine(): void {
    if (!this.d.session) return;
    if (this.quarantined.size === 0) {
      void this.d.session.remove(QUARANTINE_SESSION_KEY).catch(() => {});
      return;
    }
    const serialized: Record<string, QuarantineState> = {};
    for (const [tabId, state] of this.quarantined)
      serialized[String(tabId)] = { ...state };
    void this.d.session
      .set({ [QUARANTINE_SESSION_KEY]: serialized })
      .catch(() => {});
  }

  isQuarantined(tabId: number): boolean {
    return this.quarantined.has(tabId);
  }

  /**
   * Captures whether `tabId` is quarantined at this call's arrival order. When the worker is still loading session
   * state, the verdict is evaluated at its exact position inside `earlyEvents` replay (before `ready()` resolves).
   */
  snapshotQuarantine(tabId: number): () => boolean {
    if (this.loaded) {
      const quarantined = this.quarantined.has(tabId);
      return () => quarantined;
    }
    let quarantined = false;
    this.earlyEvents.push(() => {
      quarantined = this.quarantined.has(tabId);
    });
    return () => quarantined;
  }

  isQuarantineAwaitingReload(tabId: number): boolean {
    const q = this.quarantined.get(tabId);
    return q !== undefined && q.allowedRequestId === null;
  }

  quarantine(tabId: number, containerId: ContainerId): void {
    this.quarantined.set(tabId, {
      containerId,
      reloadStartedAt: null,
      allowedRequestId: null,
      allowedUrl: null,
      responseReceived: false,
      committedUrl: null,
    });
    // Mark every already in-flight request of this tab as distrusted so a later redirect hop cannot regain trust.
    for (const send of this.sends.values()) {
      if (send.tabId === tabId) send.quarantined = true;
    }
    this.persistQuarantine();
  }

  markQuarantineReload(tabId: number, at: number): void {
    const q = this.quarantined.get(tabId);
    if (!q) return;
    q.reloadStartedAt = at;
    this.persistQuarantine();
  }

  clearQuarantine(tabId: number): void {
    if (this.quarantined.delete(tabId)) this.persistQuarantine();
  }

  noteMainFrameError(tabId: number, requestId: string): void {
    if (!this.loaded) {
      this.earlyEvents.push(() => this.noteMainFrameError(tabId, requestId));
      return;
    }
    const q = this.quarantined.get(tabId);
    if (!q || q.allowedRequestId !== requestId) return;
    q.allowedRequestId = null;
    q.allowedUrl = null;
    q.responseReceived = false;
    q.committedUrl = null;
    this.persistQuarantine();
  }

  noteMainFrameCommitted(tabId: number, url: string, timeStamp: number): void {
    if (!this.loaded) {
      this.earlyEvents.push(() =>
        this.noteMainFrameCommitted(tabId, url, timeStamp),
      );
      return;
    }
    const q = this.quarantined.get(tabId);
    if (
      q !== undefined &&
      q.allowedRequestId !== null &&
      q.responseReceived &&
      q.reloadStartedAt !== null &&
      timeStamp >= q.reloadStartedAt &&
      gateKey(url) !== null &&
      gateKey(url) === gateKey(q.committedUrl ?? undefined)
    ) {
      this.quarantined.delete(tabId);
      this.persistQuarantine();
    }
  }

  private rememberRecentValue(
    containerId: ContainerId,
    name: string,
    value: string,
    now: number,
  ): void {
    const list = (this.recentJarValues.get(containerId) ?? []).filter(
      (entry) => entry.until > now,
    );
    list.push({ name, value, until: now + RECENT_JAR_VALUE_TTL_MS });
    this.recentJarValues.set(
      containerId,
      list.length > MAX_RECENT_JAR_VALUES
        ? list.slice(-MAX_RECENT_JAR_VALUES)
        : list,
    );
  }

  // ---------------------------------------------------------------- webRequest

  /** `webRequest.onSendHeaders` (all URLs). */
  noteSend(details: WebRequestDetails): void {
    if (details.tabId < 0) return;
    if (!this.loaded) {
      this.earlyEvents.push(() => this.noteSend(details));
      return;
    }
    const cookie = cookieHeaderOf(details.requestHeaders);
    const prevSend = this.sends.get(details.requestId);
    const q = this.quarantined.get(details.tabId);
    const record: SendRecord = {
      tabId: details.tabId,
      sentAt: details.timeStamp,
      cookie,
    };
    if (prevSend?.quarantined === true) {
      record.quarantined = true;
      if (q && q.allowedRequestId === details.requestId) {
        q.allowedRequestId = null;
        q.allowedUrl = null;
        q.responseReceived = false;
        q.committedUrl = null;
      }
    } else if (q !== undefined) {
      const eligible =
        details.type === "main_frame" &&
        q.reloadStartedAt !== null &&
        details.timeStamp >= q.reloadStartedAt;
      const rec = this.d.tabs.get(details.tabId);
      const valid =
        eligible &&
        rec?.containerId === q.containerId &&
        rec.activeSince !== null &&
        details.timeStamp >= rec.activeSince &&
        this.headerFromJar(rec.containerId, cookie);
      if (valid) {
        if (q.allowedRequestId !== details.requestId) {
          q.allowedRequestId = details.requestId;
          q.responseReceived = false;
          q.committedUrl = null;
        }
        q.allowedUrl = details.url;
        record.quarantined = false;
      } else {
        record.quarantined = true;
        if (q.allowedRequestId === details.requestId) {
          q.allowedRequestId = null;
          q.allowedUrl = null;
          q.responseReceived = false;
          q.committedUrl = null;
        }
      }
    }
    this.sends.set(details.requestId, record);
    // The verdict belongs to the moment of sending. Registered before `noteResponse`'s own wait on `ready()`, so it
    // runs first.
    void this.d.ready().then(() => {
      const rec = this.d.tabs.get(details.tabId);
      if (
        rec &&
        (rec.activeSince === null ||
          details.timeStamp < rec.activeSince + ASSIGNMENT_LAG_MS)
      )
        record.fromJar = this.headerFromJar(rec.containerId, cookie);
    });
    if (this.sends.size > 5_000) {
      // Requests that never reported completion: forget the old ones.
      const cutoff = details.timeStamp - 120_000;
      deleteWhere(this.sends, (rec) => rec.sentAt < cutoff);
    }
    if (details.type !== "main_frame") return;
    const send: MainFrameSend = {
      requestId: details.requestId,
      tabId: details.tabId,
      url: details.url,
      method: details.method,
      sentAt: details.timeStamp,
      cookie,
    };
    void this.d.ready().then(() => {
      for (const r of this.d.detector.noteSend(send)) this.renavigate(r);
    });
  }

  /** The request completed or failed: its send record goes. */
  forgetSend(requestId: string): void {
    if (!this.loaded) {
      this.earlyEvents.push(() => this.forgetSend(requestId));
      return;
    }
    this.sends.delete(requestId);
  }

  /** The request completed or failed: a re-navigation that waited for it goes now. */
  runDeferred(requestId: string): void {
    const deferred = this.deferredRenavs.get(requestId);
    if (!deferred) return;
    this.deferredRenavs.delete(requestId);
    clearTimeout(deferred.timer);
    void this.navigateAgain(deferred.renav);
  }

  /** onHeadersReceived and onBeforeRedirect: harvest Set-Cookie of container tabs into their jar. */
  noteResponse(details: WebRequestDetails): void {
    if (details.tabId < 0) return;
    if (!this.loaded) {
      this.earlyEvents.push(() => this.noteResponse(details));
      return;
    }
    const key = `${details.requestId}|${details.url}|${details.statusCode ?? ""}`;
    const now = this.now();
    if (this.harvested.has(key)) return;
    this.harvested.set(key, now);
    if (this.harvested.size > 2000)
      deleteWhere(this.harvested, (at) => now - at > 60_000);
    const headers = setCookieHeaders(details.responseHeaders);
    // Capture the trust decision inputs now: the send record is gone once the request completes.
    const send = this.sends.get(details.requestId);
    const q = this.quarantined.get(details.tabId);
    const quarantinedResponse =
      send?.quarantined === true ||
      (q !== undefined &&
        !(
          details.type === "main_frame" &&
          q.allowedRequestId === details.requestId
        ));
    if (
      !quarantinedResponse &&
      q !== undefined &&
      details.type === "main_frame" &&
      q.allowedRequestId === details.requestId &&
      details.statusCode !== undefined &&
      (details.statusCode < 300 || details.statusCode >= 400)
    ) {
      q.responseReceived = true;
      q.committedUrl = details.url;
    }
    void this.d
      .ready()
      .then(() => this.harvest(details, headers, send, quarantinedResponse));
  }

  forgetTab(tabId: number): void {
    if (!this.loaded) {
      this.earlyEvents.push(() => this.forgetTab(tabId));
      return;
    }
    this.recentResponses.delete(tabId);
    if (this.quarantined.delete(tabId)) this.persistQuarantine();
  }

  /** True when every cookie in a sent header exists in the container jar (or just rotated out): isolated request. */
  headerFromJar(containerId: ContainerId, header: string | null): boolean {
    const pairs = parseCookieHeader(header);
    if (pairs.length === 0) return true;
    const jar = this.d.containers.jar(containerId).all();
    const now = this.now();
    const recent = this.recentJarValues.get(containerId);
    if (recent) {
      const fresh = recent.filter((entry) => entry.until > now);
      if (fresh.length === 0) this.recentJarValues.delete(containerId);
      else if (fresh.length !== recent.length)
        this.recentJarValues.set(containerId, fresh);
      return pairs.every(
        ([name, value]) =>
          jar.some((c) => c.name === name && c.value === value) ||
          fresh.some((c) => c.name === name && c.value === value),
      );
    }
    return pairs.every(([name, value]) =>
      jar.some((c) => c.name === name && c.value === value),
    );
  }

  private harvest(
    details: WebRequestDetails,
    headers: string[],
    send: SendRecord | undefined,
    quarantinedResponse = false,
  ): void {
    const rec = this.d.tabs.get(details.tabId);
    if (!rec) return;
    this.recordResponse(details.tabId, details.url);
    if (headers.length === 0) return;
    const liveQ = this.quarantined.get(details.tabId);
    const liveQuarantined =
      liveQ !== undefined &&
      !(
        details.type === "main_frame" &&
        liveQ.allowedRequestId === details.requestId
      );
    if (quarantinedResponse || liveQuarantined) {
      this.d.log(
        "warn",
        `ignored ${headers.length} Set-Cookie of a quarantined pre-reload request`,
        details.url,
      );
      return;
    }
    const containerId = rec.containerId;
    // A request that went out before the tab's rules applied carried the real profile's cookies: never import its
    // answer. Shortly after the assignment Chrome may still apply the old (no) rules, so frames/subresources whose sent
    // Cookie header is known must also carry nothing but container cookies. Missing send records for tabs assigned in
    // this worker's lifetime started before listeners ran (untracked pre-assignment requests).
    const untrackedFresh =
      send === undefined &&
      (rec.activeSince === null || rec.activeSince >= this.workerStartedAt);
    const sentAt = send?.sentAt ?? details.timeStamp;
    const foreign =
      rec.activeSince === null ||
      untrackedFresh ||
      sentAt < rec.activeSince ||
      (send !== undefined &&
        sentAt < rec.activeSince + ASSIGNMENT_LAG_MS &&
        !(send.fromJar ?? this.headerFromJar(containerId, send.cookie)));
    if (foreign) {
      this.d.log(
        "warn",
        `ignored ${headers.length} Set-Cookie of a request sent outside the container's rules`,
        details.url,
      );
      return;
    }
    const jar = this.d.containers.jar(containerId);
    const topLevelSite =
      details.type === "main_frame"
        ? siteOfHttp(details.url)
        : rec.topLevelSite;
    const now = Date.now();
    // A top-level GET that raced the rules of a cookie it should have carried (the hop after a login redirect): its
    // answer must not overwrite that cookie (Drupal answers it with a fresh anonymous session). See stale-response.ts.
    const missed =
      details.type === "main_frame" && send !== undefined
        ? this.recentChanges.missedBy(containerId, {
            url: details.url,
            method: details.method,
            sentAt,
            cookie: send.cookie,
          })
        : [];
    const changes: CookieChange[] = [];
    let skipped = 0;
    for (const header of headers) {
      const parsed = parseSetCookie(header, {
        url: details.url,
        now,
        topLevelSite,
      });
      if (!parsed.ok) continue;
      if (missed.some((change) => sameCookie(change, parsed.cookie))) {
        skipped++;
        continue;
      }
      const previous = jar.get(parsed.cookie);
      const outcome = jar.upsert(parsed.cookie, { now });
      if (CHANGED.has(outcome)) {
        if (previous)
          this.rememberRecentValue(
            containerId,
            previous.name,
            previous.value,
            now,
          );
        changes.push(toChange(parsed.cookie, outcome, previous));
      }
    }
    if (skipped > 0)
      this.d.log(
        "info",
        `ignored ${skipped} Set-Cookie of a request that went out before the rules carried them`,
        details.url,
      );
    if (changes.length === 0) return;
    this.d.containers.touchJar(containerId);
    this.track(
      containerId,
      this.afterJarChange(containerId, details.timeStamp, changes),
    );
  }

  private recordResponse(tabId: number, url: string): void {
    const now = Date.now();
    const list = (this.recentResponses.get(tabId) ?? []).filter(
      (r) => now - r.at < 3_000,
    );
    list.push({ url, at: now });
    this.recentResponses.set(tabId, list.slice(-50));
  }

  // ---------------------------------------------------------------- after a jar change

  /** Install the new rules, then repair navigations that raced them and refresh the pages' document.cookie view. */
  private async afterJarChange(
    containerId: ContainerId,
    from: number,
    changes: CookieChange[],
  ): Promise<void> {
    const recent = this.recentChanges.open(containerId, from, changes);
    try {
      await this.d.rules.invalidate(containerId);
    } finally {
      recent.settle(Date.now());
    }
    const until = Date.now();
    for (const r of this.d.detector.noteChange({
      containerId,
      from,
      until,
      changes,
    }))
      this.renavigate(r);
    this.pushCookies(
      containerId,
      new Set(changes.map((c) => beaconSiteOf(c.domain))),
    );
  }

  private track(containerId: ContainerId, work: Promise<void>): void {
    let set = this.pendingWork.get(containerId);
    if (!set) this.pendingWork.set(containerId, (set = new Set()));
    const guarded = work.catch((error) =>
      this.d.log("error", "jar update failed", String(error)),
    );
    set.add(guarded);
    void guarded.finally(() => set!.delete(guarded));
  }

  /** Repeats a navigation that went out with outdated cookies, once its stale request has finished. */
  renavigate(r: Renavigation): void {
    if (!this.d.tabs.get(r.tabId) || this.deferredRenavs.has(r.requestId))
      return;
    this.d.log("info", `re-navigating tab ${r.tabId} (${r.reason})`, r.url);
    if (!this.sends.has(r.requestId)) {
      void this.navigateAgain(r);
      return;
    }
    const timer = setTimeout(() => {
      this.deferredRenavs.delete(r.requestId);
      void this.navigateAgain(r);
    }, RENAVIGATE_WAIT_MS);
    this.deferredRenavs.set(r.requestId, { renav: r, timer });
  }

  private async navigateAgain(r: Renavigation): Promise<void> {
    // The user (or the page) navigated somewhere else meanwhile: leave the tab alone.
    const latest = this.d.detector.latestSend(r.tabId);
    if (latest && latest.requestId !== r.requestId) return;
    if (!this.d.tabs.get(r.tabId)) return;
    await this.d.prepareNavigation(r.url);
    await this.d.b.tabs.update(r.tabId, { url: r.url }).catch(() => {});
  }

  /** Sends the script-visible cookies of `sites` to every frame of every tab of the container. */
  private pushCookies(containerId: ContainerId, sites: Set<string>): void {
    const jar = this.d.containers.jar(containerId);
    const now = Date.now();
    for (const tabId of this.d.tabs.tabsOf(containerId)) {
      const visible = scriptVisibleCookies(
        jar,
        this.d.tabs.get(tabId)?.topLevelSite ?? null,
        now,
      );
      const payload: Record<string, Cookie[]> = {};
      for (const site of sites)
        payload[site] = visible.filter((c) => beaconSiteOf(c.domain) === site);
      void this.d.b.tabs
        .sendMessage(tabId, { type: "facet/cookies", sites: payload })
        .catch(() => {});
    }
  }

  // ---------------------------------------------------------------- page messages

  /** The script-visible cookies of `host`'s site in the container. */
  siteSnapshot(
    containerId: ContainerId,
    host: string,
    topLevelSite: string | null,
  ): Cookie[] {
    const site = beaconSiteOf(host);
    return scriptVisibleCookies(
      this.d.containers.jar(containerId),
      topLevelSite,
      Date.now(),
    ).filter((c) => beaconSiteOf(c.domain) === site);
  }

  /** A page's `document.cookie` / `cookieStore` write; answers once the rules carry it. */
  async cookieWrite(
    tabId: number,
    sender: MessageSender,
    value: string,
    path: string,
    at: number,
  ): Promise<CookieSnapshotReply> {
    if (this.quarantined.has(tabId)) return { ok: false };
    const rec = this.d.tabs.get(tabId);
    const origin = senderOrigin(sender);
    if (!rec || rec.activeSince === null || !origin) return { ok: false };
    const host = hostnameOf(new URL(origin).hostname);
    const topLevelSite = senderTopLevelSite(sender, rec.topLevelSite);
    const jar = this.d.containers.jar(rec.containerId);
    const now = this.now();
    const before = jar.all(); // a deletion's previous value (the write parses the identity itself)
    const { parsed, outcome } = jar.applyDocumentCookieWrite(host, value, {
      secure: isSecureUrl(`${origin}/`),
      path: path.startsWith("/") ? path : "/",
      topLevelSite,
      now,
    });
    if (parsed.ok && CHANGED.has(outcome)) {
      const previous = before.find(
        (c) => cookieKey(c) === cookieKey(parsed.cookie),
      );
      if (previous)
        this.rememberRecentValue(
          rec.containerId,
          previous.name,
          previous.value,
          now,
        );
      this.d.containers.touchJar(rec.containerId);
      const from = Number.isFinite(at)
        ? Math.min(now, Math.max(now - 5_000, at))
        : now;
      const work = this.afterJarChange(rec.containerId, from, [
        toChange(parsed.cookie, outcome, previous),
      ]);
      this.track(rec.containerId, work);
      await work; // the reply doubles as the shim's fetch barrier: rules carry the cookie from here on
    }
    return {
      ok: true,
      cookies: this.siteSnapshot(rec.containerId, host, topLevelSite),
    };
  }

  /** Fetch barrier: wait until the response's Set-Cookie (if any) reached the container's rules. */
  async settle(tabId: number, url: string, method: string): Promise<void> {
    const rec = this.d.tabs.get(tabId);
    if (!rec) return;
    if (method.toUpperCase() !== "GET") {
      const deadline = Date.now() + SETTLE_WAIT_MS;
      while (
        !this.recentResponses.get(tabId)?.some((r) => r.url === url) &&
        Date.now() < deadline
      )
        await sleep(5);
    }
    await sleep(0); // let queued webRequest events run first
    await Promise.all([...(this.pendingWork.get(rec.containerId) ?? [])]);
    await this.d.rules.sync();
  }
}
