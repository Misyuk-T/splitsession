import { serializeCookieHeader } from "../jar/cookie-jar";
import {
  type Category,
  type DnrRule,
  type ExactPlan,
  type HostRule,
  type RuleSpec,
  type Scheme,
  SCHEME_ORDER,
  type SchemeSet,
} from "./types";

const urlHost = (host: string): string =>
  host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
const escapeRegex = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const schemeList = (schemes: SchemeSet): readonly Scheme[] =>
  schemes === "any"
    ? SCHEME_ORDER
    : schemes === "insecure"
      ? ["http", "ws"]
      : SCHEME_ORDER.filter((s) => schemes.includes(s));

/** Regex that matches URLs whose host is exactly `host` (any port), for the given schemes. */
export function exactHostRegex(
  host: string,
  schemes: SchemeSet = "any",
): string {
  const list = schemeList(schemes);
  const scheme =
    list.length === 4
      ? "(?:https?|wss?)"
      : list.length === 1
        ? list[0]!
        : `(?:${list.join("|")})`;
  return `^${scheme}://${escapeRegex(urlHost(host))}(?::[0-9]+)?/`;
}

/** Fallback when the regex budget is spent: `|scheme://host^` per scheme (`^` = `/`, `:` or `?`, never `.`). */
export function exactHostUrlFilters(
  host: string,
  schemes: SchemeSet = "any",
): string[] {
  return schemeList(schemes).map((scheme) => `|${scheme}://${urlHost(host)}^`);
}

/** The request categories a rule's `Category` can tell apart. */
const REQUEST_KINDS = ["sameSite", "crossSite", "crossSiteNav"] as const;
type RequestKind = (typeof REQUEST_KINDS)[number];
const covers = (category: Category, kind: RequestKind): boolean =>
  category === "all" ||
  (category === "firstParty"
    ? kind === "sameSite"
    : category === "thirdParty"
      ? kind !== "sameSite"
      : kind === "crossSiteNav");

const parentHost = (host: string): string | null => {
  const dot = host.indexOf(".");
  return dot < 0 ? null : host.slice(dot + 1);
};

/**
 * Which schemes each planned rule must still answer (same order as `rules`; empty = drop the rule) so that every
 * request gets the Cookie header it gets from all of `rules` (above the catch-all, which removes it).
 *
 * The rules depend on a request only through: its host's relation to the rule hosts (equal, or a subdomain), its
 * scheme, and its category (`RequestKind`). So a finite set of request classes stands for all requests: for every
 * rule host `h`, "exactly `h`" and "a subdomain of `h` that is no rule host" (its rules: the WIDE ones of `h` and its
 * ancestors), times four schemes, times three kinds. Hosts below no rule host only meet the catch-all.
 *
 * Rules are decided from the lowest priority up. A rule (scheme) decides exactly the classes in which it is the
 * highest matching one, as long as every higher rule is still there; it is dropped when, in each of those classes, the
 * highest rule kept below it gives the same Cookie header (none kept: the catch-all's "no Cookie"). Every step keeps
 * every class's outcome, so the result does too. A WIDE rule cannot answer a subset of schemes without becoming
 * several rules, so it is kept or dropped as a whole.
 */
export function pruneHostRules(rules: readonly HostRule[]): Scheme[][] {
  const S = SCHEME_ORDER.length;
  const variant = (rule: number, scheme: Scheme) =>
    rule * S + SCHEME_ORDER.indexOf(scheme);
  const header = rules.map((r) =>
    r.cookies.length > 0 ? serializeCookieHeader(r.cookies) : null,
  );
  const byHost = new Map<string, number[]>();
  rules.forEach((r, i) => {
    const list = byHost.get(r.host);
    if (list) list.push(i);
    else byHost.set(r.host, [i]);
  });

  /** Per variant: in each class it decides, the variants below it, highest first. */
  const decides = new Map<number, number[][]>();
  for (const host of byHost.keys()) {
    const wide: number[] = [];
    for (let h: string | null = host; h !== null; h = parentHost(h))
      for (const i of byHost.get(h) ?? []) if (!rules[i]!.exact) wide.push(i);
    const exact = byHost.get(host)!.filter((i) => rules[i]!.exact);
    for (const candidates of [[...wide, ...exact], wide])
      for (const scheme of SCHEME_ORDER)
        for (const kind of REQUEST_KINDS) {
          const matching = candidates
            .filter(
              (i) =>
                rules[i]!.schemes.includes(scheme) &&
                covers(rules[i]!.category, kind),
            )
            .sort((a, b) => rules[b]!.priority - rules[a]!.priority)
            .map((i) => variant(i, scheme));
          if (matching.length === 0) continue;
          const [top, ...below] = matching;
          const list = decides.get(top!);
          if (list) list.push(below);
          else decides.set(top!, [below]);
        }
  }

  const kept = new Set<number>();
  const result: Scheme[][] = rules.map(() => []);
  const order = rules
    .map((_, i) => i)
    .sort((a, b) => rules[a]!.priority - rules[b]!.priority);
  for (const i of order) {
    const rule = rules[i]!;
    const needed = rule.schemes.filter((scheme) =>
      (decides.get(variant(i, scheme)) ?? []).some((below) => {
        const next = below.find((v) => kept.has(v));
        const fallback =
          next === undefined ? null : header[Math.floor(next / S)]!;
        return fallback !== header[i];
      }),
    );
    const keep = rule.exact
      ? needed
      : needed.length > 0
        ? [...rule.schemes]
        : [];
    for (const scheme of keep) kept.add(variant(i, scheme));
    result[i] = keep;
  }
  return result;
}

/** Identity of a rule apart from its tabs: two rules with the same key differ only in which tabs they cover. */
export const specKey = (rule: RuleSpec): string =>
  JSON.stringify([
    rule.priority,
    { ...rule.condition, tabIds: undefined },
    rule.action,
  ]);

export const exactKey = (plan: ExactPlan): string =>
  JSON.stringify(["exact", plan]);

export interface SpecEntry {
  spec: RuleSpec;
  tabs: Set<number>;
  exact?: ExactPlan;
}

/**
 * Materialises planned rule entries into concrete specs, spending `regexBudget` first on the EXACT rules
 * where a `regexFilter` saves the most `urlFilter` rules (one per scheme it answers).
 */
export function materializeSpecs(
  entries: Iterable<SpecEntry>,
  regexBudget: number | undefined,
): RuleSpec[] {
  const list = [...entries];
  const exactRules = list.filter(
    (e): e is SpecEntry & { exact: ExactPlan } =>
      e.exact !== undefined && e.exact.schemes.length > 1,
  );
  const useRegex = new Set(
    exactRules
      .map((e, i) => ({ e, i }))
      .sort(
        (a, b) =>
          b.e.exact.schemes.length - a.e.exact.schemes.length || a.i - b.i,
      )
      .slice(0, Math.max(0, regexBudget ?? Number.POSITIVE_INFINITY))
      .map(({ e }) => e),
  );

  const materialised: RuleSpec[] = [];
  for (const entry of list) {
    const { spec, tabs, exact } = entry;
    const withTabs = (condition: DnrRule["condition"]) => ({
      ...spec,
      condition: { ...condition, tabIds: [...tabs] },
    });
    if (!exact) materialised.push(withTabs(spec.condition));
    else if (useRegex.has(entry as (typeof exactRules)[number]))
      materialised.push(
        withTabs({
          ...spec.condition,
          regexFilter: exactHostRegex(exact.host, exact.schemes),
        }),
      );
    else
      for (const urlFilter of exactHostUrlFilters(exact.host, exact.schemes))
        materialised.push(withTabs({ ...spec.condition, urlFilter }));
  }
  return materialised;
}

/**
 * Coalesces WIDE rules that differ only in their host: they answer the union of their hosts' requests at the same
 * priority with the same action, so one rule lists them all in `requestDomains`.
 */
export function coalesceWideRules(
  materialised: readonly RuleSpec[],
): RuleSpec[] {
  const merged: RuleSpec[] = [];
  const wideByKey = new Map<string, RuleSpec>();
  for (const spec of materialised) {
    const c = spec.condition;
    const wide =
      c.requestDomains !== undefined &&
      c.regexFilter === undefined &&
      (c.urlFilter === undefined || c.urlFilter === "|http://");
    if (!wide) {
      merged.push(spec);
      continue;
    }
    const key = JSON.stringify([
      spec.priority,
      {
        ...c,
        requestDomains: undefined,
        tabIds: [...c.tabIds!].sort((a, b) => a - b),
      },
      spec.action,
    ]);
    const known = wideByKey.get(key);
    if (known) known.condition.requestDomains!.push(...c.requestDomains!);
    else {
      const own = {
        ...spec,
        condition: { ...c, requestDomains: [...c.requestDomains!] },
      };
      wideByKey.set(key, own);
      merged.push(own);
    }
  }
  return merged;
}
