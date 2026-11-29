import type { CookieJar } from "../jar/cookie-jar";
import { labelCount } from "../site";
import type { ContainerId, Cookie } from "../types";

/** Chrome allows 5000 session rules with modifyHeaders/redirect actions; we start warning at 4000. */
export const SESSION_RULE_SOFT_LIMIT = 4000;
export const SESSION_RULE_HARD_LIMIT = 5000;
/** Chrome's cap on regexFilter rules; the engine keeps its budget below it. */
export const REGEX_RULE_LIMIT = 1000;
export const REGEX_RULE_BUDGET = 900;

/**
 * 2, not 1: the restore gate (`core/restore.ts`) uses priority 1 for its `block` and `allow` rules, and an `allow`
 * cancels every modifyHeaders rule of the same priority or lower (measured), so no cookie rule may sit at 1.
 */
export const CATCH_ALL_PRIORITY = 2;
export const HOST_PRIORITY_BASE = 10;
/** Above the highest secure-band priority (10 + 4*63 + 3 = 265). */
export const INSECURE_PRIORITY_BASE = 300;
/** Global (no tabIds) answers: static default `{}`, strict-mode guard `{g:1}`, "managed origin" `{m:1}`. */
export const DEFAULT_BEACON_PRIORITY = 900;
export const STRICT_GUARD_PRIORITY = 920;
export const MANAGED_BEACON_PRIORITY = 950;
/** `tabs.TAB_ID_NONE`: in a session rule's `tabIds` it matches requests that belong to no tab (service workers...). */
export const TAB_ID_NONE = -1;
export const BEACON_PRIORITY = 1000;
/** Hosts cannot have more than 127 labels; capping keeps the priority bands apart. */
const MAX_PRIORITY_LABELS = 63;

export const BEACON_URL = "http://ctr.localhost/whoami";
/** `|` anchors the start, `^` accepts end-of-URL or a separator such as `?`, so cache-busting queries still match. */
export const BEACON_URL_FILTER = "|http://ctr.localhost/whoami^";
/** Above this many bytes of JSON a site's cookie snapshot is left out of the beacon (`o: 1` instead). */
export const BEACON_COOKIE_BYTE_LIMIT = 200_000;

/**
 * Without an explicit list DNR skips `main_frame`, so navigations would go out with the real profile's
 * cookies and a 302 login's `Set-Cookie` would land in the real profile.
 */
export const ALL_RESOURCE_TYPES = [
  "main_frame",
  "sub_frame",
  "xmlhttprequest",
  "websocket",
  "script",
  "stylesheet",
  "image",
  "font",
  "media",
  "ping",
  "csp_report",
  "object",
  "webtransport",
  "webbundle",
  "other",
] as const;
export type DnrResourceType = (typeof ALL_RESOURCE_TYPES)[number];

export interface DnrHeaderOperation {
  header: string;
  operation: "set" | "remove" | "append";
  value?: string;
}

/** Structural subset of chrome.declarativeNetRequest.Rule that SplitSession emits. */
export interface DnrRule {
  id: number;
  priority: number;
  condition: {
    /** Always present on per-container rules; absent only on the global beacon answers. */
    tabIds?: number[];
    resourceTypes: DnrResourceType[];
    /** Chrome compares the request URL with its initiator; no initiator (browser-initiated) counts as third-party. */
    domainType?: "firstParty" | "thirdParty";
    requestMethods?: string[];
    requestDomains?: string[];
    initiatorDomains?: string[];
    urlFilter?: string;
    regexFilter?: string;
  };
  action:
    | {
        type: "modifyHeaders";
        requestHeaders?: DnrHeaderOperation[];
        responseHeaders?: DnrHeaderOperation[];
      }
    | { type: "redirect"; redirect: { url: string } }
    | { type: "block" }
    /** Only the restore gate's openers (`core/restore.ts`); it cancels modifyHeaders rules of its priority and below. */
    | { type: "allow" };
}

export type RuleSpec = Omit<DnrRule, "id">;

/** Hands out rule IDs; the engine implements it on top of its ID pool. */
export interface RuleIdAllocator {
  next(): number;
}

export function createSequentialAllocator(start = 1): RuleIdAllocator {
  let current = start;
  return { next: () => current++ };
}

export interface CompileGroupInput {
  /** Tabs sharing this jar view. Must be non-empty, non-negative integers. */
  tabIds: readonly number[];
  containerId: ContainerId;
  /** Display name, echoed in the beacon (page marker, title prefix). Pass it only when pages may see it. */
  containerName?: string;
  jar: CookieJar;
  /** Top-level site of the group (`siteOf`), used to include the right partitioned (CHIPS) cookies. */
  topLevelSite?: string | null;
  now?: number;
  /** How many regexFilter rules this compile may emit; EXACT rules beyond it use urlFilter rules. Default: no cap. */
  regexBudget?: number;
  /** Opaque page-visible key of this container on `site` (registrable domain). Never the container ID. */
  pageKeyOf(site: string): string;
  /** Sites (registrable domains) whose frames get a beacon answer even without cookies: the sites the tabs are on. */
  frameSites?: Iterable<string>;
}

export interface CompiledRules {
  addRules: DnrRule[];
  /** IDs of `addRules`, same order; remove them with `updateSessionRules({removeRuleIds})` to retire the group. */
  ruleIds: number[];
  /** Number of `regexFilter` rules among `addRules`. */
  regexRuleCount: number;
}

export interface CompileTabInput extends Omit<CompileGroupInput, "tabIds"> {
  tabId: number;
}

/** @deprecated name kept for Stage A callers; same shape as `CompiledRules`. */
export type CompiledTabRules = CompiledRules;

/** Tabs of one container that see the same jar view: the same top-level site while the jar holds partitioned cookies. */
export interface TabGroupInput {
  /** Must be non-empty, non-negative integers. */
  tabIds: readonly number[];
  /** Top-level site of the group (`siteOf`), used to include the right partitioned (CHIPS) cookies. */
  topLevelSite?: string | null;
  /** Sites (registrable domains) whose frames get a beacon answer even without cookies: the sites the tabs are on. */
  frameSites?: Iterable<string>;
}

export interface CompileContainerInput extends Omit<
  CompileGroupInput,
  "tabIds" | "topLevelSite" | "frameSites"
> {
  /** Non-empty. */
  groups: readonly TabGroupInput[];
}

export type Scheme = "http" | "https" | "ws" | "wss";
export type SchemeSet = "any" | "insecure" | readonly Scheme[];
export const SCHEME_ORDER: readonly Scheme[] = ["http", "https", "ws", "wss"];

/**
 * Which requests of its matcher a cookie rule answers: every request (`all`, a host whose
 * cookies are all `SameSite=None`), same-site ones, cross-site ones, or cross-site top-level GET navigations (one
 * step higher than `thirdParty`, which also matches them).
 */
export type Category = "all" | "firstParty" | "thirdParty" | "crossSiteNav";

/** A cookie rule as planned, before pruning and materialisation. */
export interface HostRule {
  host: string;
  /** EXACT: requests to `host` only; WIDE: to `host` and its subdomains (`requestDomains`). */
  exact: boolean;
  /** Schemes it answers: all four, or plain `http` (WIDE) / `http` + `ws` (EXACT) for the plain-http band. */
  schemes: readonly Scheme[];
  category: Category;
  priority: number;
  /** Already filtered for the category; empty = remove the Cookie header. */
  cookies: Cookie[];
}

/** An EXACT cookie rule after pruning, before it becomes one regexFilter rule or one urlFilter rule per scheme. */
export interface ExactPlan {
  host: string;
  /** The schemes it still answers (`pruneHostRules`). */
  schemes: readonly Scheme[];
  priority: number;
  category: Category;
  action: DnrRule["action"];
}

const labels = (host: string): number =>
  Math.min(labelCount(host), MAX_PRIORITY_LABELS);
/**
 * Four steps per label: WIDE, WIDE cross-site navigation, EXACT, EXACT cross-site navigation. A deeper host's lowest
 * rule still beats every rule of its parent.
 */
export const hostRulePriority = (host: string): number =>
  HOST_PRIORITY_BASE + 4 * labels(host);
export const exactHostRulePriority = (host: string): number =>
  HOST_PRIORITY_BASE + 4 * labels(host) + 2;
export const insecureHostRulePriority = (host: string): number =>
  INSECURE_PRIORITY_BASE + 4 * labels(host);
export const insecureExactHostRulePriority = (host: string): number =>
  INSECURE_PRIORITY_BASE + 4 * labels(host) + 2;
/** Offset of the `thirdParty` + `main_frame` + GET rule above its host rule. */
export const CROSS_SITE_NAVIGATION_STEP = 1;
export const beaconSitePriority = (site: string): number =>
  BEACON_PRIORITY + labels(site);

export function totalRuleCount(
  compiled: Iterable<Pick<CompiledRules, "ruleIds">>,
): number {
  let total = 0;
  for (const { ruleIds } of compiled) total += ruleIds.length;
  return total;
}

export function isOverSoftLimit(total: number): boolean {
  return total > SESSION_RULE_SOFT_LIMIT;
}
