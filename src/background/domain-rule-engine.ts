import {
  type ContainerId,
  decideRule,
  type DomainRule,
  findRule,
  hasCtrMarker,
  isFallbackRule,
  isHttpUrl,
  linkTarget,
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
  /** May the tab leave its container where it stands (no other window can hold a reference to its document)? */
  canLeaveInPlace(tabId: number): boolean;
  /**
   * Takes the page at `url` out of the tab, then the tab out of its container, and loads the address again. `onLeft` runs
   * before that. Resolves with null, or with another address the tab went to meanwhile: it is still in its container
   * when the page could not be taken out (`url`, or the page that came instead), and out of it when the user went on.
   */
  leaveInPlace(
    tabId: number,
    url: string,
    onLeft: () => void,
  ): Promise<string | null>;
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
 * opener could then read the container's cookies and storage) or send it to the choose page. A tab that only leaves its
 * container stays, with its history, when no other window can hold it (`handleCommitted`).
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
    { container: ContainerId; at: number; popup: Promise<boolean> }
  >();

  /** Tabs that leave their container once the navigation under way has committed (`handleCommitted`). */
  private readonly leaving = new Set<number>();
  /** Site each tab's latest navigation started at: a server redirect may commit another one. */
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
    if (container !== null)
      this.children.set(child, {
        container,
        at: this.now(),
        popup: popup.catch(() => true),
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
    if (!(await this.childIsPopup(tabId))) this.children.delete(tabId);
  }

  forgetTab(tabId: number): void {
    this.actions.delete(tabId);
    this.children.delete(tabId);
    this.moving.delete(tabId);
    this.leaving.delete(tabId);
    this.started.delete(tabId);
  }

  /**
   * The main frame of a tab committed a page. A tab on its way out of its container leaves now, and not before: until
   * the old document is gone its last requests (a `sendBeacon` as it unloads) must go out as the container. The page that
   * committed has loaded in the container too and goes the same way. The tab stays, and with it its back/forward
   * history; the address is loaded a second time, as the real profile.
   */
  async handleCommitted(details: NavigationDetails): Promise<void> {
    const { tabId, url } = details;
    if (!this.leaving.delete(tabId) || this.moving.has(tabId)) return;
    const site = ruleKeyOf(url);
    const decision = decideRule(
      findRule(this.deps.rules(), url),
      this.deps.containerOf(tabId),
    );
    // A server redirect may have led back to a site that belongs in the container.
    if (
      site === null ||
      decision.kind !== "move" ||
      decision.containerId !== null
    )
      return;
    if (!this.deps.canLeaveInPlace(tabId)) {
      await this.handleBeforeNavigate(details, { inPlace: false, retry: true });
      return;
    }
    this.deps.log("info", `domain rule: ${site} -> no container, same tab`);
    this.moving.add(tabId);
    let shown: string | null;
    try {
      shown = await this.deps.leaveInPlace(tabId, url, () =>
        this.exemptions.markSite(tabId, null, site),
      );
    } finally {
      this.moving.delete(tabId);
    }
    if (shown === null) return;
    const outcome = await this.handleBeforeNavigate(
      { ...details, url: shown },
      { inPlace: false, retry: shown === url },
    );
    // The request may have left while the tab was still changing hands.
    if (outcome === "skipped" && this.deps.containerOf(tabId) === null)
      await this.deps.navigate(tabId, shown);
  }

  /**
   * The user started the navigation that has just committed (typed address, bookmark), the one kind that moves a tab to a
   * sign-in provider's container. After a server redirect that holds only when it began at a provider of the same
   * container (`google.com` -> `www.google.com`): from another site it is a step of a sign-in.
   */
  async handleUserNavigation(
    details: NavigationDetails,
    redirected: boolean,
  ): Promise<"moved" | "asked" | "skipped"> {
    const { tabId, url } = details;
    const rules = this.deps.rules();
    const rule = findRule(rules, url);
    if (!rule?.sso) return "skipped";
    const from = this.started.get(tabId);
    const sameProvider = (r: DomainRule) =>
      r.sso && r.domain === from && r.containerId === rule.containerId;
    if (redirected && !rules.some(sameProvider)) return "skipped";
    return this.handleBeforeNavigate(details, { direct: true });
  }

  /**
   * `inPlace`: may a tab that leaves its container stay (false: that was tried)?
   * `direct`: the user started this navigation (known once it has committed).
   */
  async handleBeforeNavigate(
    details: NavigationDetails,
    { inPlace = true, direct = false, retry = false } = {},
  ): Promise<"moved" | "asked" | "skipped"> {
    const { tabId, frameId } = details;
    // A link on Facebook is judged by the site it leads to: the server redirect that takes it there is not judged.
    const url = linkTarget(details.url);
    if (
      tabId < 0 ||
      frameId !== 0 ||
      details.documentLifecycle === "prerender" ||
      !isHttpUrl(url)
    )
      return "skipped";
    const site = ruleKeyOf(url);
    if (site === null) return "skipped";
    this.started.set(tabId, site);

    const childOfPopup = await this.childIsPopup(tabId);
    this.leaving.delete(tabId);

    // An explicit `#ctr=` marker SplitSession honours wins over any rule, now and for the navigation SplitSession repeats without
    // it. A marker SplitSession ignores is just part of the URL.
    if (hasCtrMarker(details.url)) {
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
    const rule = findRule(this.deps.rules(), url);
    // A page may have sent the tab to the provider: it comes back to a site that keeps its exemption.
    const signIn = rule?.sso === true && !direct;
    const exempt =
      this.exemptions.check(tabId, current, site, signIn) && !inherited;
    if (!rule || exempt || signIn) return "skipped";
    // The fallback rule leaves a popup window alone for as long as it stays in its parent's container: a login in it
    // takes longer than the grace period, and replacing the popup would cut its `window.opener`.
    if (inParentsContainer && childOfPopup && isFallbackRule(rule))
      return "skipped";
    const decision = decideRule(rule, current);
    if (decision.kind === "none") return "skipped";
    if (!retry && !this.allowAction(tabId)) {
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

    if (
      decision.containerId === null &&
      inPlace &&
      this.deps.canLeaveInPlace(tabId)
    ) {
      this.leaving.add(tabId);
      return "moved";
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
