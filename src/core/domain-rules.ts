import {
  hostnameOf,
  isIpHost,
  isPublicSuffix,
  registrableDomain,
} from "./site";
import type { ContainerId } from "./types";

/** `chrome.storage.local` key holding the rule list. */
export const DOMAIN_RULES_KEY = "domainRules";
/**
 * `chrome.storage.local` key of the rules older builds cannot read: the "*" rule and the `plain` rules. Kept apart from
 * `domainRules`, which holds only what every build understands, so a downgrade ignores these instead of choking on them.
 */
export const MORE_RULES_KEY = "domainRulesMore";

/** `plain`: open outside containers, like any other site. */
export type RuleAction = "always" | "ask" | "plain";

/** The domain of the fallback rule: it applies to every site without a rule of its own, and is always applied last. */
export const FALLBACK_DOMAIN = "*";

/** One rule per registrable domain (eTLD+1), or the fallback rule. `containerId` is set exactly for `always`. */
export interface DomainRule {
  domain: string;
  action: RuleAction;
  containerId?: ContainerId;
  /**
   * The site is a single sign-on provider (`always` rules only): a tab that gets there from another page (a link, a
   * redirect, a popup) stays where it is; only a navigation the user starts (typed address, bookmark) follows the rule.
   * The value says when the provider's cookies are cleared from a container other than the rule's own.
   */
  sso?: SsoClear;
}

/** When a sign-in provider's session is cleared from the container it was used in. */
export const SSO_CLEAR_MODES = [
  "keep",
  "tab",
  "container",
  "15s",
  "60s",
] as const;
export type SsoClear = (typeof SSO_CLEAR_MODES)[number];
export const isSsoClear = (x: unknown): x is SsoClear =>
  (SSO_CLEAR_MODES as readonly unknown[]).includes(x);
/** Seconds a timed mode waits after the last tab left the provider. */
export const ssoClearDelayMs = (mode: SsoClear): number | null =>
  mode === "15s" ? 15_000 : mode === "60s" ? 60_000 : null;

export type DomainCheck =
  { ok: true; domain: string } | { ok: false; message: string };

/**
 * What a rule is keyed by: the registrable domain of a host or URL, or the bare host for hosts without one
 * (IP addresses, `localhost`). Null for anything that is not an http(s) site.
 */
export function ruleKeyOf(hostOrUrl: string): string | null {
  const trimmed = hostOrUrl.trim();
  if (trimmed === "") return null;
  let host: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    host = hostnameOf(url.hostname);
  } else {
    // "github.com", "github.com/login", "www.github.com:8080": take what a browser would call the host.
    let url: URL;
    try {
      url = new URL(`http://${trimmed}`);
    } catch {
      return null;
    }
    host = hostnameOf(url.hostname);
  }
  if (host === "" || /[\s/]/.test(host)) return null;
  return registrableDomain(host) ?? host;
}

/** Validates what the user typed into the "domain" field of a rule and reduces it to its registrable domain. */
export function normalizeRuleDomain(input: string): DomainCheck {
  const raw = input.trim();
  if (raw === "")
    return { ok: false, message: "Enter a site, for example github.com." };
  if (/\s/.test(raw))
    return { ok: false, message: "A site cannot contain spaces." };
  if (raw.length > 253)
    return { ok: false, message: "That address is too long." };
  const key = ruleKeyOf(raw);
  if (key === null)
    return { ok: false, message: "That does not look like a site address." };
  const host = key.replace(/^\[|\]$/g, "");
  if (
    !isIpHost(host) &&
    !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(
      key.replace(/\.$/, ""),
    )
  ) {
    // Punycode is fine; raw non-ASCII labels arrive here already converted by the URL parser.
    return { ok: false, message: "Use letters, digits, dots and dashes only." };
  }
  if (isPublicSuffix(host))
    return {
      ok: false,
      message: `“${key}” is a public suffix, not a single site.`,
    };
  return { ok: true, domain: key };
}

export const isFallbackRule = (rule: DomainRule): boolean =>
  rule.domain === FALLBACK_DOMAIN;

/**
 * A rule older builds also know: stored in `domainRules` and exported in `rules`. The others go to `domainRulesMore`
 * and `moreRules`.
 */
export const isBasicRule = (rule: DomainRule): boolean =>
  rule.action !== "plain" && !isFallbackRule(rule) && rule.sso === undefined;

/** The rule that applies to a URL, if any: the rule of its site, else the fallback rule. */
export function findRule(
  rules: readonly DomainRule[],
  url: string,
): DomainRule | undefined {
  const key = ruleKeyOf(url);
  if (key === null) return undefined;
  return (
    rules.find((r) => r.domain === key) ??
    rules.find((r) => r.domain === FALLBACK_DOMAIN)
  );
}

export type RuleCheck =
  { ok: true; rule: DomainRule } | { ok: false; message: string };

/** Validates a rule (from the options form, the API or an imported file). `known` are the existing container IDs. */
export function validateRule(
  raw: unknown,
  known: ReadonlySet<ContainerId>,
): RuleCheck {
  if (typeof raw !== "object" || raw === null)
    return { ok: false, message: "A rule must be an object." };
  const r = raw as Record<string, unknown>;
  if (typeof r.domain !== "string")
    return { ok: false, message: 'A rule needs a "domain".' };
  const fallback = r.domain.trim() === FALLBACK_DOMAIN;
  const domain = fallback
    ? ({ ok: true, domain: FALLBACK_DOMAIN } as const)
    : normalizeRuleDomain(r.domain);
  if (!domain.ok) return { ok: false, message: domain.message };
  // `true` (an early build) means "keep"; `false` and absent mean no provider.
  const sso: SsoClear | undefined =
    r.sso === true ? "keep" : isSsoClear(r.sso) ? r.sso : undefined;
  if (r.sso !== undefined && r.sso !== false && sso === undefined)
    return { ok: false, message: 'A rule\'s "sso" is not a known setting.' };
  if (sso !== undefined && (r.action !== "always" || fallback))
    return {
      ok: false,
      message: 'A single sign-on provider needs "always open in" and a site.',
    };
  if (r.action === "ask" && !fallback)
    return { ok: true, rule: { domain: domain.domain, action: "ask" } };
  if (r.action === "plain")
    return { ok: true, rule: { domain: domain.domain, action: "plain" } };
  if (r.action !== "always")
    return {
      ok: false,
      message: fallback
        ? 'The rule for all other sites must be "always" or "plain".'
        : 'A rule\'s action must be "always", "ask" or "plain".',
    };
  if (typeof r.containerId !== "string" || r.containerId === "")
    return { ok: false, message: "Choose the container for “always open in”." };
  if (!known.has(r.containerId))
    return { ok: false, message: "That container does not exist." };
  return {
    ok: true,
    rule: {
      domain: domain.domain,
      action: "always",
      containerId: r.containerId,
      ...(sso !== undefined ? { sso } : {}),
    },
  };
}

export type RuleDecision =
  | { kind: "none" }
  | { kind: "move"; containerId: ContainerId | null }
  | { kind: "ask" };

/**
 * What a rule asks for when a tab currently in `current` (null: no container) navigates to the rule's site.
 * Whether the navigation is exempt (explicitly placed tab) is the caller's business.
 */
export function decideRule(
  rule: DomainRule | undefined,
  current: ContainerId | null,
): RuleDecision {
  if (!rule) return { kind: "none" };
  if (rule.action === "ask") return { kind: "ask" };
  if (rule.action === "plain")
    return current === null
      ? { kind: "none" }
      : { kind: "move", containerId: null };
  if (rule.containerId === undefined || rule.containerId === current)
    return { kind: "none" };
  return { kind: "move", containerId: rule.containerId };
}

/** Rules without their container (after a container was deleted) can never fire: drop them. */
export function pruneRules(
  rules: readonly DomainRule[],
  known: ReadonlySet<ContainerId>,
): DomainRule[] {
  return rules.filter(
    (r) =>
      r.action === "ask" ||
      r.action === "plain" ||
      (r.containerId !== undefined && known.has(r.containerId)),
  );
}

/** Sort order of the rule list: by domain, the fallback rule last. */
export function compareRules(a: DomainRule, b: DomainRule): number {
  return (
    Number(isFallbackRule(a)) - Number(isFallbackRule(b)) ||
    a.domain.localeCompare(b.domain)
  );
}

/** Insert or replace by domain; the list stays sorted by domain, the fallback rule last. */
export function upsertRule(
  rules: readonly DomainRule[],
  rule: DomainRule,
): DomainRule[] {
  return [...rules.filter((r) => r.domain !== rule.domain), rule].sort(
    compareRules,
  );
}

export function isDomainRule(x: unknown): x is DomainRule {
  if (typeof x !== "object" || x === null) return false;
  const r = x as Record<string, unknown>;
  if (typeof r.domain !== "string" || r.domain === "") return false;
  if (r.action === "ask")
    return r.containerId === undefined && r.domain !== FALLBACK_DOMAIN;
  if (r.action === "plain") return r.containerId === undefined;
  return (
    r.action === "always" &&
    typeof r.containerId === "string" &&
    r.containerId !== "" &&
    (r.sso === undefined || (isSsoClear(r.sso) && r.domain !== FALLBACK_DOMAIN))
  );
}

// ---- Navigation URL helpers for the choose page and the rule engine ----

/**
 * The container reference in a `#ctr=<name or id>` marker (see Facet.handleCtrMarker), or null when the address has
 * none. Same grammar as the engine's: `ctr` is one `&`-separated parameter of the fragment.
 */
export function ctrMarkerRef(url: string): string | null {
  const hashAt = url.indexOf("#");
  if (hashAt === -1) return null;
  const match = /(?:^|&)ctr=([^&]*)/.exec(url.slice(hashAt + 1));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

export const hasCtrMarker = (url: string): boolean =>
  ctrMarkerRef(url) !== null;

/** The address the choose page was opened for. Only http(s) addresses are acceptable. */
export function parseChooseParams(search: string): {
  url: string | null;
  tab: number | null;
} {
  const params = new URLSearchParams(search);
  const raw = params.get("url");
  let url: string | null = null;
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "http:" || parsed.protocol === "https:")
        url = parsed.href;
    } catch {
      url = null;
    }
  }
  const tabRaw = params.get("tab");
  const tab =
    tabRaw !== null && /^\d{1,10}$/.test(tabRaw) ? Number(tabRaw) : null;
  return { url, tab };
}
