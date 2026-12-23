import type { ContainerInfo } from "../../background/facet";
import { ConfirmDialog } from "../components/Dialog";

/** "Clear the cookies of <name>?": its logins are forgotten; tabs, saved tabs and settings stay. */
export const ClearCookiesDialog = ({
  container,
  cookies,
  busy,
  onCancel,
  onConfirm,
}: {
  container: ContainerInfo;
  /** Cookies stored now, null while they are being counted. */
  cookies: number | null;
  busy: boolean;
  onCancel(): void;
  onConfirm(): void;
}) => (
  <ConfirmDialog
    title={`Clear the cookies of “${container.name}”?`}
    confirmLabel="Clear cookies"
    danger
    busy={busy}
    onCancel={onCancel}
    onConfirm={onConfirm}
  >
    <p>
      {cookies === null
        ? "Counting the cookies…"
        : cookies === 0
          ? "This container holds no cookies."
          : `${cookies === 1 ? "The cookie" : `All ${cookies} cookies`} of this container will be forgotten: you are signed out of its sites.`}
      {container.tabCount > 0 &&
        " Its open tabs stay open; reload them to see the change."}
    </p>
    <p class="fx-secondary">
      Other containers and your ordinary browsing are not touched. This cannot
      be undone.
    </p>
  </ConfirmDialog>
);
