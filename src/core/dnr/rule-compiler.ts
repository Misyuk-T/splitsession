import { serializeCookieHeader } from "../jar/cookie-jar";
import {
  isPotentiallyTrustworthyHost,
  isSameOrSubdomain,
  labelCount,
} from "../site";
import type { Cookie } from "../types";
import { beaconDataUrl, buildSiteBeaconPayloads } from "./beacon";
import {
  coalesceWideRules,
  exactKey,
  materializeSpecs,
  pruneHostRules,
  type SpecEntry,
  specKey,
} from "./compress";
import {
  ALL_RESOURCE_TYPES,
  BEACON_PRIORITY,
  BEACON_URL_FILTER,
  beaconSitePriority,
  CATCH_ALL_PRIORITY,
  type Category,
  type CompileContainerInput,
  type CompiledRules,
  type CompileGroupInput,
  type CompileTabInput,
  CROSS_SITE_NAVIGATION_STEP,
  type DnrHeaderOperation,
  type DnrRule,
  exactHostRulePriority,
  type ExactPlan,
  type HostRule,
  hostRulePriority,
  insecureExactHostRulePriority,
  insecureHostRulePriority,
  type RuleIdAllocator,
  type RuleSpec,
  type Scheme,
  SCHEME_ORDER,
} from "./types";

/**
 * Compiles one container jar into declarativeNetRequest session rules for a GROUP of tabs (every tab of the
 * container, or, when the jar holds partitioned cookies, every tab of the container with the same top-level site).
 * Rules carry `tabIds: [...group]`, so the rule count grows with containers and hosts, not with tabs. A container's
 * groups compile together (`compileContainerRules`): a rule identical in several groups is emitted once for all
 * their tabs, so only what really depends on the top-level site (hosts and beacon answers with partitioned cookies)
 * is repeated per group.
 *
 * Types and priority helpers live in `types.ts`, pruning/materialisation/coalescing in `compress.ts`, and beacon
 * and global/no-tab rules in `beacon.ts`. All public symbols are re-exported from this module.
 */

export {
  beaconDataUrl,
  beaconSiteOf,
  buildSiteBeaconPayloads,
  compileManagedBeaconRule,
  compileManagedWorkerScriptRule,
  compileNoTabRule,
  compileNoTabWorkerScriptRule,
  compileStrictGuardRule,
  groupCookiesBySite,
  scriptVisibleCookies,
} from "./beacon";
export {
  exactHostRegex,
  exactHostUrlFilters,
  pruneHostRules,
} from "./compress";
export {
  ALL_RESOURCE_TYPES,
  BEACON_COOKIE_BYTE_LIMIT,
  BEACON_PRIORITY,
  BEACON_URL,
  BEACON_URL_FILTER,
  beaconSitePriority,
  CATCH_ALL_PRIORITY,
  type CompileContainerInput,
  type CompiledRules,
  type CompiledTabRules,
  type CompileGroupInput,
  type CompileTabInput,
  createSequentialAllocator,
  CROSS_SITE_NAVIGATION_STEP,
  DEFAULT_BEACON_PRIORITY,
  type DnrHeaderOperation,
  type DnrResourceType,
  type DnrRule,
  exactHostRulePriority,
  HOST_PRIORITY_BASE,
  type HostRule,
  hostRulePriority,
  INSECURE_PRIORITY_BASE,
  insecureExactHostRulePriority,
  insecureHostRulePriority,
  isOverSoftLimit,
  MANAGED_BEACON_PRIORITY,
  REGEX_RULE_BUDGET,
  REGEX_RULE_LIMIT,
  type RuleIdAllocator,
  type Scheme,
  SESSION_RULE_HARD_LIMIT,
  SESSION_RULE_SOFT_LIMIT,
  STRICT_GUARD_PRIORITY,
  TAB_ID_NONE,
  type TabGroupInput,
  totalRuleCount,
} from "./types";

export function compileTabRules(
  input: CompileTabInput,
  allocator: RuleIdAllocator,
): CompiledRules {
  const { tabId, ...rest } = input;
  return compileGroupRules({ ...rest, tabIds: [tabId] }, allocator);
}

export function compileGroupRules(
  input: CompileGroupInput,
  allocator: RuleIdAllocator,
): CompiledRules {
  const { tabIds, topLevelSite = null, frameSites, ...rest } = input;
  return compileContainerRules(
    { ...rest, groups: [{ tabIds, topLevelSite, frameSites }] },
    allocator,
  );
}

function categoryCondition(category: Category): Partial<DnrRule["condition"]> {
  if (category === "all") return {};
  if (category === "crossSiteNav")
    return {
      domainType: "thirdParty",
      resourceTypes: ["main_frame"],
      requestMethods: ["get"],
    };
  return { domainType: category };
}

const stripSetCookie = (): DnrHeaderOperation[] => [
  { header: "set-cookie", operation: "remove" },
];

function cookieAction(cookies: Cookie[]): DnrRule["action"] {
  return {
    type: "modifyHeaders",
    requestHeaders:
      cookies.length > 0
        ? [
            {
              header: "cookie",
              operation: "set",
              value: serializeCookieHeader(cookies),
            },
          ]
        : [{ header: "cookie", operation: "remove" }],
    responseHeaders: stripSetCookie(),
  };
}

/** Cookie rules for one matcher, split by SameSite. */
function cookieRules(
  host: string,
  exact: boolean,
  schemes: readonly Scheme[],
  priority: number,
  cookies: Cookie[],
): HostRule[] {
  const rule = (
    category: Category,
    list: Cookie[],
    p = priority,
  ): HostRule => ({
    host,
    exact,
    schemes,
    category,
    priority: p,
    cookies: list,
  });
  const none = cookies.filter((c) => c.sameSite === "none");
  if (none.length === cookies.length) return [rule("all", cookies)];
  const out = [rule("firstParty", cookies), rule("thirdParty", none)];
  const lax = cookies.filter((c) => c.sameSite !== "strict");
  if (lax.length === none.length) return out; // the thirdParty rule already says it
  out.push(rule("crossSiteNav", lax, priority + CROSS_SITE_NAVIGATION_STEP));
  return out;
}

/**
 * Compiles a container's tab groups into one rule set. Each group compiles as it would on its own; rules that two
 * groups emit identically apart from `tabIds` (the catch-all, the rules of every host whose cookies do not depend on
 * the top-level site, beacon answers without partitioned cookies) become ONE rule with the union of their tabs.
 * `tabIds` is an "any of" condition, so the merged rule matches exactly the requests the separate rules matched, at the
 * same priority: the rule count grows with containers, hosts and partitioned-cookie variants, not with tabs or the
 * sites they are on.
 */
export function compileContainerRules(
  input: CompileContainerInput,
  allocator: RuleIdAllocator,
): CompiledRules {
  const { containerName, jar, now = Date.now(), pageKeyOf } = input;
  if (input.groups.length === 0)
    throw new RangeError("compileContainerRules: no tab group");
  for (const { tabIds } of input.groups) {
    if (tabIds.length === 0)
      throw new RangeError("compileGroupRules: empty tab group");
    for (const tabId of tabIds) {
      if (!Number.isInteger(tabId) || tabId < 0) {
        // tabId -1 would match every request that does not belong to a tab (service workers, other extensions).
        throw new RangeError(`compileGroupRules: invalid tabId ${tabId}`);
      }
    }
  }
  /**
   * Rules in first-emission order; a rule emitted again by another group only adds its tabs. EXACT cookie rules stay
   * plans (`exact`) until every group is in and the regex budget is shared out.
   */
  const specs = new Map<string, SpecEntry>();
  const add = (rule: RuleSpec, exact?: ExactPlan): void => {
    const key = exact ? exactKey(exact) : specKey(rule);
    const known = specs.get(key);
    if (known) for (const t of rule.condition.tabIds ?? []) known.tabs.add(t);
    else
      specs.set(key, {
        spec: rule,
        tabs: new Set(rule.condition.tabIds),
        exact,
      });
  };

  for (const group of input.groups) {
    const { tabIds, topLevelSite = null } = group;
    const base = () => ({
      tabIds: [...tabIds],
      resourceTypes: [...ALL_RESOURCE_TYPES],
    });

    add({
      priority: CATCH_ALL_PRIORITY,
      condition: base(),
      action: {
        type: "modifyHeaders",
        requestHeaders: [{ header: "cookie", operation: "remove" }],
        responseHeaders: stripSetCookie(),
      },
    });

    interface HostPlan {
      host: string;
      /** Everything a secure request to exactly `host` carries. */
      full: Cookie[];
      /** Same, over plain http. */
      plain: Cookie[];
      /** Domain cookies only: what unknown subdomains of `host` inherit. */
      wide: Cookie[];
      widePlain: Cookie[];
      hasHostOnly: boolean;
    }
    const plans: HostPlan[] = [];
    for (const host of jar.hosts(now)) {
      const full = jar.cookiesForHost(host, {
        secure: true,
        topLevelSite,
        now,
      });
      if (full.length === 0) continue; // e.g. only partitioned cookies of another site
      const plain = jar.cookiesForHost(host, {
        secure: false,
        topLevelSite,
        now,
      });
      plans.push({
        host,
        full,
        plain,
        wide: full.filter((c) => !c.hostOnly),
        widePlain: plain.filter((c) => !c.hostOnly),
        hasHostOnly: full.some((c) => c.hostOnly),
      });
    }

    const hostRules: HostRule[] = [];
    for (const { host, full, wide, hasHostOnly } of plans) {
      // With no Domain cookie matching `host`, no ancestor has one either, so subdomains correctly fall through to
      // the catch-all (or to an ancestor rule that is equally empty of matching cookies).
      if (wide.length > 0)
        hostRules.push(
          ...cookieRules(
            host,
            false,
            SCHEME_ORDER,
            hostRulePriority(host),
            wide,
          ),
        );
      if (hasHostOnly)
        hostRules.push(
          ...cookieRules(
            host,
            true,
            SCHEME_ORDER,
            exactHostRulePriority(host),
            full,
          ),
        );
    }

    // A host needs its own http rules if it holds Secure cookies, or if an ancestor does (the ancestor's higher-band
    // http rule would otherwise also win for this host and hide this host's own cookies).
    const insecureHosts: string[] = [];
    const byDepth = [...plans].sort(
      (a, b) =>
        labelCount(a.host) - labelCount(b.host) || (a.host < b.host ? -1 : 1),
    );
    for (const { host, full, plain } of byDepth) {
      if (isPotentiallyTrustworthyHost(host)) continue;
      const differs = plain.length !== full.length;
      if (
        differs ||
        insecureHosts.some((parent) => isSameOrSubdomain(host, parent))
      )
        insecureHosts.push(host);
    }
    for (const host of insecureHosts) {
      const plan = plans.find((p) => p.host === host)!;
      // `cookieRules` covers every request category (one rule without domainType, or the split), also with an
      // empty list: a missing http rule would let the secure-band rule (Secure cookies included) answer plain http.
      if (plan.wide.length > 0)
        hostRules.push(
          ...cookieRules(
            host,
            false,
            ["http"],
            insecureHostRulePriority(host),
            plan.widePlain,
          ),
        );
      if (plan.hasHostOnly)
        hostRules.push(
          ...cookieRules(
            host,
            true,
            ["http", "ws"],
            insecureExactHostRulePriority(host),
            plan.plain,
          ),
        );
    }

    // Only what changes some request's Cookie header becomes a rule (see `pruneHostRules`).
    const keep = pruneHostRules(hostRules);
    hostRules.forEach((rule, i) => {
      const schemes = keep[i]!;
      if (schemes.length === 0) return;
      const condition = {
        ...base(),
        ...categoryCondition(rule.category),
        requestDomains: [rule.host],
      };
      const action = cookieAction(rule.cookies);
      if (!rule.exact) {
        // The plain-http band answers `http://` only; the secure band every scheme.
        const urlFilter = rule.schemes.length === 1 ? "|http://" : undefined;
        add({
          priority: rule.priority,
          condition: urlFilter ? { ...condition, urlFilter } : condition,
          action,
        });
        return;
      }
      const exact: ExactPlan = {
        host: rule.host,
        schemes,
        priority: rule.priority,
        category: rule.category,
        action,
      };
      add({ priority: rule.priority, condition, action }, exact);
    });

    // Beacon: a generic "ask again" answer, and one answer per site with that site's page key and cookie snapshot.
    const named = containerName === undefined ? {} : { n: containerName };
    add({
      priority: BEACON_PRIORITY,
      condition: { ...base(), urlFilter: BEACON_URL_FILTER },
      action: {
        type: "redirect",
        redirect: { url: beaconDataUrl({ p: 1, ...named }) },
      },
    });
    for (const [site, payload] of buildSiteBeaconPayloads(
      jar,
      topLevelSite,
      now,
      { pageKeyOf, containerName, frameSites: group.frameSites },
    )) {
      add({
        priority: beaconSitePriority(site),
        condition: {
          ...base(),
          urlFilter: BEACON_URL_FILTER,
          initiatorDomains: [site],
        },
        action: { type: "redirect", redirect: { url: beaconDataUrl(payload) } },
      });
    }
  }

  const materialised = materializeSpecs(specs.values(), input.regexBudget);
  const merged = coalesceWideRules(materialised);
  const addRules: DnrRule[] = merged.map((spec) => ({
    id: allocator.next(),
    ...spec,
  }));
  const regexRuleCount = addRules.filter(
    (r) => r.condition.regexFilter !== undefined,
  ).length;
  return { addRules, ruleIds: addRules.map((rule) => rule.id), regexRuleCount };
}
