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
  /** May the tab leave its container where it stands (no other window can hold a reference to its document)? */
  canLeaveInPlace(tabId: number): boolean;
  /** Takes the tab out of its container and loads the page it just committed again. `onLeft` runs in between. */
  leaveInPlace(details: NavigationDetails, onLeft: () => void): Promise<void>;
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
  /** `webNavigation.onCommitted` only. */
  transitionType?: string;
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

  /** Tabs whose latest navigation was left alone on purpose (a marker, a placement, a popup's first moments): a server redirect of it is too. */
  private readonly shielded = new Set<number>();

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

  forgetTab(tabId: number): void {
    this.actions.delete(tabId);
    this.children.delete(tabId);
    this.moving.delete(tabId);
    this.leaving.delete(tabId);
    this.shielded.delete(tabId);
  }

  /**
   * The main frame of a tab committed a page. A tab on its way out of its container leaves now, and not before: until
   * the old document is gone its last requests (a `sendBeacon` as it unloads) must go out as the container. The tab
   * stays, and with it its back/forward history. The page is loaded a second time, as the real profile.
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
    this.deps.log("info", `domain rule: ${site} -> no container, same tab`);
    this.moving.add(tabId);
    try {
      await this.deps.leaveInPlace(details, () =>
        this.exemptions.markSite(tabId, null, site),
      );
    } finally {
      this.moving.delete(tabId);
    }
  }

  /**
   * The main frame of a tab committed a page it reached through a server redirect (`transitionQualifiers` has
   * `server_redirect`): `onBeforeNavigate` saw only the address the redirect started from. Only the site's own rules apply
   * to it, not `*`, and a navigation that was left alone on purpose keeps its redirect alone too.
   */
  handleServerRedirect(
    details: NavigationDetails,
  ): Promise<"moved" | "asked" | "skipped"> {
    return this.handleBeforeNavigate(details, true);
  }

  async handleBeforeNavigate(
    details: NavigationDetails,
    redirected = false,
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
    if (redirected && this.shielded.has(tabId)) return "skipped";
    if (!redirected) {
      this.shielded.delete(tabId);
      this.leaving.delete(tabId);
    }

    // An explicit `#ctr=` marker SplitSession honours wins over any rule, now and for the navigation SplitSession repeats without
    // it. A marker SplitSession ignores is just part of the URL.
    if (hasCtrMarker(url)) {
      const container = await this.deps.markerContainer(details);
      if (container !== null) {
        this.exemptions.markPlacement(tabId, container);
        this.shielded.add(tabId);
        return "skipped";
      }
    }

    // The tab is already being moved: a second navigation of the same old document must not move it again (two tabs).
    // Checked after the marker's `await` (nothing awaits between here and `moving.add`). Any other navigation of the tab is
    // skipped too: the old tab is closed once the move is over.
    if (this.moving.has(tabId)) return "skipped";

    const current = this.deps.containerOf(tabId);
    // A redirect of a plain tab is left alone: a single sign-on chain that starts outside containers (an app behind
    // Cloudflare Access, a login through GitHub) keeps its cookies in one jar, and a move after the response has arrived
    // would repeat a single-use request from another one.
    if (redirected && current === null) return "skipped";
    const child = this.children.get(tabId);
    // A tab opened by a container page is its parent's business for its first moments (OAuth popups!): while it is
    // being assigned the parent's container (the registry already says so before the placement event fires) and
    // while it keeps it, it is not judged. Moved elsewhere in the meantime, it is a tab like any other.
    const inParentsContainer =
      child !== undefined && current === child.container;
    if (child) {
      const age = this.now() - child.at;
      if (age <= CHILD_GRACE_MS && childOfPopup) {
        if (current === null || inParentsContainer) {
          this.shielded.add(tabId);
          return "skipped";
        }
      } else if (age > CHILD_GRACE_MS && !inParentsContainer)
        this.children.delete(tabId);
    }

    // The placement that gave a link's tab its parent's container is not a deliberate choice about the site it goes to.
    const inherited =
      child !== undefined && inParentsContainer && !childOfPopup;
    const exempt = this.exemptions.check(tabId, current, site) && !inherited;
    const rule = findRule(this.deps.rules(), url);
    if (exempt) this.shielded.add(tabId);
    if (!rule || exempt) return "skipped";
    if (redirected && isFallbackRule(rule)) return "skipped";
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

    if (decision.containerId === null && this.deps.canLeaveInPlace(tabId)) {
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
