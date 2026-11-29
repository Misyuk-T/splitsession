import { type CookieJar, isExpired } from "../jar/cookie-jar";
import { registrableDomain } from "../site";
import type { BeaconPayload, Cookie } from "../types";
import {
  ALL_RESOURCE_TYPES,
  BEACON_COOKIE_BYTE_LIMIT,
  BEACON_URL_FILTER,
  CATCH_ALL_PRIORITY,
  type DnrRule,
  MANAGED_BEACON_PRIORITY,
  STRICT_GUARD_PRIORITY,
  TAB_ID_NONE,
} from "./types";

/** Key used to group cookies into beacon snapshots: the registrable domain, or the host itself when it has none. */
export function beaconSiteOf(host: string): string {
  return registrableDomain(host) ?? host;
}

/** Non-HttpOnly, unexpired cookies a page of this group could see through `document.cookie` (on some host). */
export function scriptVisibleCookies(
  jar: CookieJar,
  topLevelSite: string | null,
  now: number,
): Cookie[] {
  return jar
    .all()
    .filter(
      (c) =>
        !c.httpOnly &&
        !isExpired(c, now) &&
        (!c.partitioned ||
          (topLevelSite !== null && c.partitionKey === topLevelSite)),
    );
}

/** Script-visible cookies grouped by `beaconSiteOf(cookie.domain)`, sorted by site. */
export function groupCookiesBySite(
  cookies: readonly Cookie[],
): Map<string, Cookie[]> {
  const bySite = new Map<string, Cookie[]>();
  for (const cookie of cookies) {
    const site = beaconSiteOf(cookie.domain);
    const list = bySite.get(site);
    if (list) list.push(cookie);
    else bySite.set(site, [cookie]);
  }
  return new Map([...bySite].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * One payload per site: the site's page key, the container name when pages may see it, and that site's
 * script-visible cookies (the content script answers `document.cookie` for its own host from them with the core jar).
 * Sites in `frameSites` without cookies get an empty snapshot. Oversized snapshots become `o: 1`.
 */
export function buildSiteBeaconPayloads(
  jar: CookieJar,
  topLevelSite: string | null,
  now: number,
  options: {
    pageKeyOf(site: string): string;
    containerName?: string;
    frameSites?: Iterable<string>;
  },
): Map<string, BeaconPayload> {
  const bySite = groupCookiesBySite(
    scriptVisibleCookies(jar, topLevelSite, now),
  );
  for (const site of options.frameSites ?? [])
    if (!bySite.has(site)) bySite.set(site, []);
  const result = new Map<string, BeaconPayload>();
  for (const site of [...bySite.keys()].sort()) {
    const cookies = bySite.get(site)!;
    const identity: BeaconPayload =
      options.containerName === undefined
        ? { c: options.pageKeyOf(site) }
        : { c: options.pageKeyOf(site), n: options.containerName };
    const tooBig = JSON.stringify(cookies).length > BEACON_COOKIE_BYTE_LIMIT;
    // The group's site only when the snapshot depends on it (partitioned cookies in `k`); otherwise the shim's own
    // estimate stands in (as for every container without partitioned cookies), and the answer is the same for all
    // groups, so their beacon rules merge (`compileContainerRules`).
    const s = cookies.some((c) => c.partitioned) ? topLevelSite : null;
    result.set(
      site,
      tooBig ? { ...identity, o: 1 } : { ...identity, k: cookies, s },
    );
  }
  return result;
}

export function beaconDataUrl(payload: object): string {
  return `data:application/json,${encodeURIComponent(JSON.stringify(payload))}`;
}

/**
 * Global answer for frames on origins SplitSession has seen inside containers, in tabs WITHOUT a container: tells the
 * shim to keep service workers away and to hide container-namespaced storage. Not tab-scoped; dynamic rule.
 */
export function compileManagedBeaconRule(
  id: number,
  managedSites: readonly string[],
): DnrRule | null {
  if (managedSites.length === 0) return null;
  return {
    id,
    priority: MANAGED_BEACON_PRIORITY,
    condition: {
      resourceTypes: ["xmlhttprequest"],
      urlFilter: BEACON_URL_FILTER,
      initiatorDomains: [...managedSites],
    },
    action: { type: "redirect", redirect: { url: beaconDataUrl({ m: 1 }) } },
  };
}

/** Strict mode, after the user agreed: every frame of every tab is told to refuse service-worker registration. */
export function compileStrictGuardRule(id: number): DnrRule {
  return {
    id,
    priority: STRICT_GUARD_PRIORITY,
    condition: {
      resourceTypes: ["xmlhttprequest"],
      urlFilter: BEACON_URL_FILTER,
    },
    action: { type: "redirect", redirect: { url: beaconDataUrl({ g: 1 }) } },
  };
}

/**
 * Session rule for requests that belong to NO tab (`tabIds: [TAB_ID_NONE]`: service workers, shared workers, other
 * extensions, browser-initiated requests) to sites containers use AND that a page of such a site started
 * (`initiatorDomains`): both their `Cookie` and their `Set-Cookie` are dropped. A worker of the real profile that
 * answers a container tab's navigation with its own fetch has the worker's site as initiator, so it can neither carry
 * the real profile's session into the container (the request goes without cookies) nor write into the real
 * profile's cookie store. Requests with NO initiator (the browser's own: a background session refresh such as Google's
 * device-bound session credentials, favicon and update fetches, a navigation typed in the omnibox) do not match
 * `initiatorDomains`, so they keep the real profile's cookies: stripping them could sign the real profile out.
 * Cost: requests of the real profile that a managed site's worker or shared worker starts go without cookies too.
 * Strict mode only.
 */
export function compileNoTabRule(
  id: number,
  managedSites: readonly string[],
): DnrRule | null {
  if (managedSites.length === 0) return null;
  return {
    id,
    priority: CATCH_ALL_PRIORITY,
    condition: {
      tabIds: [TAB_ID_NONE],
      requestDomains: [...managedSites],
      initiatorDomains: [...managedSites],
      resourceTypes: [...ALL_RESOURCE_TYPES],
    },
    action: {
      type: "modifyHeaders",
      requestHeaders: [{ header: "cookie", operation: "remove" }],
      responseHeaders: [{ header: "set-cookie", operation: "remove" }],
    },
  };
}

/**
 * Strict mode, after the user agreed: a session rule that blocks every script request belonging to no tab. A service
 * worker's script (and its update checks and `importScripts`) is fetched like that (measured, Chromium 156: type
 * `script`, tab ID -1; a shared worker's main script is `xmlhttprequest`), so no service worker can be installed in the
 * profile even by a realm the shim never patched. Cost: `importScripts` and static module imports of shared workers.
 * Deliberately NOT limited by `initiatorDomains` (unlike the cookie rule above): it touches no cookies, so a
 * browser-initiated request cannot lose a session to it, and a service worker must be refused on sites no container
 * has visited yet as well.
 */
export function compileNoTabWorkerScriptRule(id: number): DnrRule {
  return {
    id,
    priority: CATCH_ALL_PRIORITY,
    condition: { tabIds: [TAB_ID_NONE], resourceTypes: ["script"] },
    action: { type: "block" },
  };
}

/**
 * Without strict mode: a session rule that blocks script requests belonging to no tab (`tabIds: [-1]`) to managed sites
 * (sites containers have used) that a page of such a site started. That is how a service worker's script, its update
 * checks and `importScripts` are fetched (measured: type `script`, tab ID -1, the registering page's site as initiator),
 * so no realm on such a site can install a service worker, in any tab, whether SplitSession's scripts run there or not
 * (they are registered only while containers are in use). `initiatorDomains` keeps workers of other sites free to
 * import scripts from a managed site (a CDN). Cost: shared workers of managed sites cannot `importScripts` or
 * statically import modules from their own site. Strict mode replaces it with the global block above.
 */
export function compileManagedWorkerScriptRule(
  id: number,
  managedSites: readonly string[],
): DnrRule | null {
  if (managedSites.length === 0) return null;
  return {
    id,
    priority: CATCH_ALL_PRIORITY,
    condition: {
      tabIds: [TAB_ID_NONE],
      resourceTypes: ["script"],
      requestDomains: [...managedSites],
      initiatorDomains: [...managedSites],
    },
    action: { type: "block" },
  };
}
