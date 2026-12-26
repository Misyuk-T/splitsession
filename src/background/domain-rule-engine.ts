import {
  type ContainerId,
  decideRule,
  type DomainRule,
  findRule,
  hasCtrMarker,
  isFallbackRule,
  isHttpUrl,
  ruleKeyOf,
} from "../core";
import type { ExemptionManager } from "./exemption-manager";

/** A tab opened from a container page is assigned asynchronously, and OAuth hops follow quickly: it is not judged for this long. */
const CHILD_GRACE_MS = 5_000;
/** At most this many rule actions per tab within the window: a loop guard of last resort. */
const ACTION_LIMIT = 4;
const ACTION_WINDOW_MS = 10_000;

export interface RuleEngineDeps {
  rules(): readonly DomainRule[];
  /** Container of a tab, or null for a plain tab. */
  containerOf(tabId: number): ContainerId | null;
  /**
   * The container a `#ctr=` marker of this navigation puts the tab in, or null when SplitSession ignores the marker (no such
   * container, tab already in one, navigation started by a page). The engine handles honoured markers itself.
   */
  markerContainer(details: NavigationDetails): Promise<ContainerId | null>;
  /**
   * Moves the tab into the container (null: out of its container) by opening `url` in a FRESH tab at the same place
   * (no `window.opener`, no document another context could script) and closing the old one. `onCreated` runs with the new tab's ID once it is
   * in the container and before it navigates. Resolves with the new tab's ID.
   */
  replaceTab(
    tabId: number,
    containerId: ContainerId | null,
    url: string,
    onCreated: (newTabId: number) => void,
  ): Promise<number>;
  navigate(tabId: number, url: string): Promise<void>;
  chooseUrl(url: string, tabId: number): string;
  log(level: "info" | "warn" | "error", message: string, data?: unknown): void;
  now?(): number;
}

export interface NavigationDetails {
  tabId: number;
  frameId: number;
  url: string;
  documentLifecycle?: string;
  timeStamp?: number;
}

/**
 * Domain rules (Firefox "Always open in" / "Ask"): when the main frame of a tab starts a navigation to a site that has
 * a rule, move the tab into the right container (the address is opened in a fresh tab of the container and the old
 * tab is closed, like Firefox's Multi-Account Containers: a tab that stays alive keeps its `window.opener`, and the
 * opener could then read the container's cookies and storage) or send it to the choose page.
 *
 * Loop safety: the new tab is placed in the container before it navigates, so its navigation finds it in the right
 * container (decision "none"); every deliberate placement exempts the next navigation (see `Exemptions`); and a
 * per-tab action limit, whose history the new tab inherits, stops anything else. The first request, the one that triggered the rule, has already left as the real profile
 * (docs/limits.md).
 */
export class DomainRuleEngine {
  private readonly actions = new Map<number, number[]>();
  /** Tabs whose move or choose-page redirect is under way: the old document can start another navigation meanwhile (an omnibox search does). */
  private readonly moving = new Set<number>();
  private readonly children = new Map<
    number,
    {
      container: ContainerId;
      at: number;
      popup: Promise<boolean>;
      /** It has shown its first page. */
      landed?: boolean;
    }
  >();

  /** Address each tab's latest navigation started from: a server redirect may commit another one. */
  private readonly started = new Map<number, string>();

  private readonly now: () => number;

  constructor(
    private readonly exemptions: ExemptionManager,
    private readonly deps: RuleEngineDeps,
  ) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * A page of a container tab opened `child`: the engine's own copy of the inheritance, to close the race with it.
   * `popup` says whether the child is a popup window (an OAuth popup keeps its parent's container for its first moments);
   * a tab opened by a link is judged like any other. Until it is known the child counts as a popup.
   */
  noteChildOfContainerTab(
    child: number,
    parent: number,
    popup: Promise<boolean> = Promise.resolve(true),
  ): void {
    const container = this.deps.containerOf(parent);
    if (container === null) return;
    const known = popup.catch(() => true);
    this.children.set(child, { container, at: this.now(), popup: known });
    this.exemptions.markInherited(child, container);
    void known.then((is) => this.exemptions.markPopup(child, container, is));
  }

  /** Worker start: a sign-in in a popup may outlast the worker, and `*` must still leave the popup alone. */
  restoreChildren(): void {
    for (const { tabId, container, popup } of this.exemptions.inherited())
      if (
        !this.children.has(tabId) &&
        this.deps.containerOf(tabId) === container
      )
        this.children.set(tabId, {
          container,
          at: -Infinity,
          popup: Promise.resolve(popup),
          landed: true,
        });
  }

  /**
   * A tab was placed in `containerId` (null: out of every container). A child placed anywhere but its parent's
   * container has left its parent's hands for good, also when it comes back before it navigates.
   */
  noteTabAssigned(tabId: number, containerId: ContainerId | null): void {
    const child = this.children.get(tabId);
    if (child && containerId !== child.container) this.children.delete(tabId);
  }

  /**
   * The user chose the container of a tab (the choose page). A link's tab is no longer where it is because of its
   * parent, also when the choice was its parent's container. A popup window stays its parent's.
   */
  async noteChoice(tabId: number): Promise<void> {
    if (await this.childIsPopup(tabId)) return;
    if (this.children.delete(tabId)) this.exemptions.forget(tabId);
  }

  /** Tab ID replaced by another (prerender swap). */
  moveTab(from: number, to: number): void {
    const child = this.children.get(from);
    const started = this.started.get(from);
    this.forgetTab(from);
    if (child) this.children.set(to, child);
    if (started !== undefined) this.started.set(to, started);
  }

  forgetTab(tabId: number): void {
    this.actions.delete(tabId);
    this.children.delete(tabId);
    this.moving.delete(tabId);
    this.started.delete(tabId);
  }

  /**
   * Did the user open this page (typed address, bookmark, a tab put in its container for it), and not another page?
   * `byUser` is what Chrome says of the navigation. After a server redirect that holds only within the site
   * (`google.com` -> `www.google.com`); from another site it is a step of a sign-in.
   */
  openedByUser(
    { tabId, url }: NavigationDetails,
    byUser: boolean,
    redirected: boolean,
  ): boolean {
    const site = ruleKeyOf(url);
    if (site === null) return false;
    const from = this.started.get(tabId);
    if (
      byUser &&
      (!redirected || (from !== undefined && ruleKeyOf(from) === site))
    )
      return true;
    return this.exemptions.isPlaced(tabId, this.deps.containerOf(tabId), site);
  }

  /**
   * The main frame of a tab committed a page. Two things are known only now, after the request has left:
   * - the user started the navigation: the one kind that moves a tab to a sign-in provider's container;
   * - a server redirect led here. Only the first page of a tab a link opened is judged, by the site's own rule: a link on
   *   facebook.com goes through `l.facebook.com`. Any other redirect may be a step of a sign-in (app -> provider, or
   *   back with a single-use code), which a move would break.
   */
  async handleLanded(
    details: NavigationDetails,
    byUser: boolean,
    redirected: boolean,
  ): Promise<"moved" | "asked" | "skipped"> {
    const { tabId, url } = details;
    if (!isHttpUrl(url)) return "skipped";
    const child = this.children.get(tabId);
    const firstOfLink = child !== undefined && !child.landed;
    if (child) child.landed = true;
    const rules = this.deps.rules();
    const rule = findRule(rules, url);
    if (!rule) return "skipped";
    if (byUser && this.openedByUser(details, byUser, redirected))
      return rule.sso ? this.judge(details, true) : "skipped";
    const from = this.started.get(tabId);
    if (
      !redirected ||
      !firstOfLink ||
      this.deps.containerOf(tabId) !== child.container ||
      isFallbackRule(rule) ||
      (from !== undefined && findRule(rules, from)?.sso) ||
      (await child.popup)
    )
      return "skipped";
    return this.judge(details);
  }

  handleBeforeNavigate(
    details: NavigationDetails,
  ): Promise<"moved" | "asked" | "skipped"> {
    if (
      details.frameId === 0 &&
      details.documentLifecycle !== "prerender" &&
      isHttpUrl(details.url)
    )
      this.started.set(details.tabId, details.url);
    return this.judge(details);
  }

  /** `direct`: the user started this navigation (known once it has committed). */
  private async judge(
    details: NavigationDetails,
    direct = false,
  ): Promise<"moved" | "asked" | "skipped"> {
    const { tabId, frameId, url } = details;
    if (
      tabId < 0 ||
      frameId !== 0 ||
      details.documentLifecycle === "prerender" ||
      !isHttpUrl(url)
    )
      return "skipped";
    const site = ruleKeyOf(url);
    if (site === null) return "skipped";

    const childOfPopup = await this.childIsPopup(tabId);

    // An explicit `#ctr=` marker SplitSession honours wins over any rule, now and for the navigation SplitSession repeats without
    // it. A marker SplitSession ignores is just part of the URL.
    if (hasCtrMarker(url)) {
      const container = await this.deps.markerContainer(details);
      if (container !== null) {
        this.exemptions.markPlacement(tabId, container);
        return "skipped";
      }
    }

    // The tab is already being moved: a second navigation of the same old document must not move it again (two tabs).
    // Checked after the marker's `await` (nothing awaits between here and `moving.add`). Any other navigation of the tab is
    // skipped too: the old tab is closed once the move is over.
    if (this.moving.has(tabId)) return "skipped";

    const current = this.deps.containerOf(tabId);
    const child = this.children.get(tabId);
    // A tab opened by a container page is its parent's business for its first moments (OAuth popups!): while it is
    // being assigned the parent's container (the registry already says so before the placement event fires) and
    // while it keeps it, it is not judged. Moved elsewhere in the meantime, it is a tab like any other.
    const inParentsContainer =
      child !== undefined && current === child.container;
    if (child) {
      const age = this.now() - child.at;
      if (age <= CHILD_GRACE_MS && childOfPopup) {
        if (current === null || inParentsContainer) return "skipped";
      } else if (age > CHILD_GRACE_MS && !inParentsContainer)
        this.children.delete(tabId);
    }

    // The placement that gave a link's tab its parent's container is not a deliberate choice about the site it goes to.
    const inherited =
      child !== undefined && inParentsContainer && !childOfPopup;
    const exempt = this.exemptions.check(tabId, current, site) && !inherited;
    const rule = findRule(this.deps.rules(), url);
    if (!rule || exempt) return "skipped";
    if (rule.sso && !direct) return "skipped";
    // The fallback rule leaves a popup window alone for as long as it stays in its parent's container: a login in it
    // takes longer than the grace period, and replacing the popup would cut its `window.opener`.
    if (inParentsContainer && childOfPopup && isFallbackRule(rule))
      return "skipped";
    const decision = decideRule(rule, current);
    if (decision.kind === "none") return "skipped";
    if (!this.allowAction(tabId)) {
      this.deps.log(
        "warn",
        `domain rules: too many actions on tab ${tabId}, leaving it alone`,
        url,
      );
      return "skipped";
    }

    if (decision.kind === "ask") {
      this.deps.log("info", `domain rule: ask for ${site} in tab ${tabId}`);
      this.moving.add(tabId);
      try {
        await this.deps.navigate(tabId, this.deps.chooseUrl(url, tabId));
      } finally {
        this.moving.delete(tabId);
      }
      return "asked";
    }

    this.deps.log(
      "info",
      `domain rule: ${site} -> ${decision.containerId ?? "no container"} in tab ${tabId}`,
    );
    const history = this.actions.get(tabId) ?? [];
    this.moving.add(tabId);
    try {
      await this.deps.replaceTab(
        tabId,
        decision.containerId,
        url,
        (newTabId) => {
          // The repeated navigation is the placement's own: it must not be judged again. The new tab carries the old
          // one's action history, or a chain of client-side redirects between ruled sites would never meet the limit.
          this.exemptions.markSite(newTabId, decision.containerId, site);
          this.actions.set(newTabId, [...history]);
        },
      );
    } finally {
      this.moving.delete(tabId);
    }
    return "moved";
  }

  /** Is the tab a popup window opened by a container page? False for tabs the engine knows nothing about. */
  private async childIsPopup(tabId: number): Promise<boolean> {
    const child = this.children.get(tabId);
    return child ? child.popup : false;
  }

  private allowAction(tabId: number): boolean {
    const now = this.now();
    const recent = (this.actions.get(tabId) ?? []).filter(
      (t) => now - t < ACTION_WINDOW_MS,
    );
    if (recent.length >= ACTION_LIMIT) {
      this.actions.set(tabId, recent);
      return false;
    }
    recent.push(now);
    this.actions.set(tabId, recent);
    return true;
  }
}
