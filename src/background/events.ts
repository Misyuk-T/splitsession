import type { Container, ContainerId } from "../core";

/** What the engine tells the Stage C modules (tab groups, badges, domain rules). Emitted by `Facet`. */
export type FacetEvent =
  | { type: "tab-assigned"; tabId: number; containerId: ContainerId }
  /** Also emitted when a tab is closed; the tab may already be gone. */
  | { type: "tab-unassigned"; tabId: number; containerId: ContainerId }
  /** SplitSession opened a tab for a link of a container page; it is in the container and has not navigated yet. */
  | { type: "link-opened"; tabId: number; openerTabId: number }
  | { type: "tab-replaced"; added: number; removed: number }
  /** From `Facet.createContainer` and `Facet.restoreContainer`: every way a container is added goes through them. */
  | { type: "container-created"; container: Container }
  | {
      type: "container-updated";
      container: Container;
      renamed: boolean;
      recolored: boolean;
    }
  | { type: "container-deleted"; id: ContainerId }
  /** Tabs waiting for the user's choice (restore) were added or removed; `tabIds` are the tabs concerned. */
  | { type: "restore-held"; tabIds: number[] };

export type FacetEventListener = (event: FacetEvent) => void;

/** Synchronous fan-out. A listener that throws never affects the engine or the other listeners. */
export class FacetEvents {
  private readonly listeners = new Set<FacetEventListener>();

  on(listener: FacetEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: FacetEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        console.error("[splitsession] event listener failed", error);
      }
    }
  }
}
