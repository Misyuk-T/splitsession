import type { ComponentChildren } from "preact";

import { IconChevron } from "../icons";

export type SectionId = "general" | "agent" | "rules" | "advanced";

/** What a section needs from the page to be an accordion: the page owns the state, so a menu click or a link like `#rules` can open it. */
export interface SectionState {
  open: boolean;
  onToggle(open: boolean): void;
}

/** The id of a section's toggle button (what the menu and `#hash` links focus). */
export const sectionToggleId = (id: SectionId) => `${id}-toggle`;

/**
 * A settings section as an accordion: the heading holds one full-width button (icon, name, chevron) with `aria-expanded`, not a native `<details>`.
 * The body is not rendered while closed.
 */
export const Accordion = ({
  id,
  title,
  icon,
  open,
  onToggle,
  children,
}: SectionState & {
  id: SectionId;
  title: string;
  icon: ComponentChildren;
  children: ComponentChildren;
}) => (
  <section class="opt-section" aria-labelledby={`${id}-title`} id={id}>
    <h2 id={`${id}-title`}>
      <button
        type="button"
        id={sectionToggleId(id)}
        class="opt-acc__toggle"
        aria-expanded={open}
        aria-controls={`${id}-body`}
        onClick={() => onToggle(!open)}
      >
        <span class="opt-acc__icon" aria-hidden="true">
          {icon}
        </span>
        <span class="opt-acc__title">{title}</span>
        <span
          class={`opt-acc__chevron${open ? " opt-acc__chevron--open" : ""}`}
          aria-hidden="true"
        >
          <IconChevron />
        </span>
      </button>
    </h2>
    {open && (
      <div id={`${id}-body`} class="opt-section__body">
        {children}
      </div>
    )}
  </section>
);
