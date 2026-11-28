import { useCallback, useEffect, useState } from "preact/hooks";

import { Logo } from "../components/Logo";
import { IconAgent, IconShield, IconSliders, IconWrench } from "../icons";
import { useContainers } from "../useContainers";
import { type SectionId, sectionToggleId } from "./Accordion";
import { type AdvancedOpen, AdvancedSection } from "./AdvancedSection";
import { BridgeSection } from "./BridgeSection";
import { GeneralSection } from "./GeneralSection";
import { RulesSection } from "./RulesSection";

const FOLDED: ReadonlyArray<keyof AdvancedOpen> = ["transfer", "diagnostics"];
const SECTIONS: ReadonlyArray<SectionId> = [
  "general",
  "agent",
  "rules",
  "advanced",
];

type OpenSections = Record<SectionId, boolean>;

/** General is open at first; the others are folded. Several can be open at once. */
const INITIAL_OPEN: OpenSections = {
  general: true,
  agent: false,
  rules: false,
  advanced: false,
};

/** A hash as a section (`#agents` is `#agent`) or a folded part of Advanced; null for anything else. */
function parseHash(hash: string): {
  section: SectionId;
  folded?: keyof AdvancedOpen;
} | null {
  let raw: string;
  try {
    raw = decodeURIComponent(hash.replace(/^#/, ""));
  } catch {
    return null;
  }
  const id = raw === "agents" ? "agent" : raw;
  const folded = FOLDED.find((key) => key === id);
  if (folded) return { section: "advanced", folded };
  const section = SECTIONS.find((key) => key === id);
  return section ? { section } : null;
}

/**
 * Opens what a menu click or a link like `options.html#agent` (also `#agents`, `#rules`, `#advanced`) points at, scrolls to it and puts
 * keyboard focus on its heading button. `#transfer` and `#diagnostics` also open that folded part of Advanced and land on its button.
 * A link or hash change asks again each time (`request`), so the same menu item works twice.
 */
function useSectionRequest(
  openSection: (id: SectionId) => void,
  openFolded: (key: keyof AdvancedOpen) => void,
): (hash: string) => boolean {
  const [request, setRequest] = useState<{ n: number; hash: string } | null>(
    null,
  );
  const go = useCallback(
    (hash: string): boolean => {
      const target = parseHash(hash);
      if (!target) return false;
      openSection(target.section);
      if (target.folded) openFolded(target.folded);
      setRequest((now) => ({ n: (now?.n ?? 0) + 1, hash }));
      return true;
    },
    [openSection, openFolded],
  );
  // The open state has been rendered when this runs, so the button to land on exists.
  useEffect(() => {
    if (!request) return;
    const target = parseHash(request.hash);
    if (!target) return;
    const button = document.getElementById(
      target.folded ?? sectionToggleId(target.section),
    );
    if (!button) return;
    button.scrollIntoView({ block: "start" });
    button.focus({ preventScroll: true });
  }, [request]);
  useEffect(() => {
    const onHash = () => void go(location.hash);
    onHash();
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [go]);
  return go;
}

export const Options = () => {
  const { containers, error, reload } = useContainers();
  const [sections, setSections] = useState<OpenSections>(INITIAL_OPEN);
  const [advanced, setAdvanced] = useState<AdvancedOpen>({
    transfer: false,
    diagnostics: false,
  });
  const openSection = useCallback(
    (id: SectionId) => setSections((now) => ({ ...now, [id]: true })),
    [],
  );
  const openFolded = useCallback(
    (key: keyof AdvancedOpen) =>
      setAdvanced((now) => ({ ...now, [key]: true })),
    [],
  );
  const go = useSectionRequest(openSection, openFolded);
  const state = (id: SectionId) => ({
    open: sections[id],
    onToggle: (open: boolean) => setSections((now) => ({ ...now, [id]: open })),
  });
  // A menu click on the hash that is already in the address bar fires no hashchange: handle it here, and keep the address bar in step.
  const navigate = (id: SectionId) => (event: MouseEvent) => {
    event.preventDefault();
    if (location.hash !== `#${id}`) history.pushState(null, "", `#${id}`);
    go(`#${id}`);
  };
  return (
    <div class="opt-page">
      <header class="opt-head">
        <Logo size={32} />
        <h1>SplitSession settings</h1>
      </header>
      <nav class="opt-nav" aria-label="Sections">
        <a href="#general" onClick={navigate("general")}>
          <IconSliders />
          General
        </a>
        {__FULL__ && (
          <a href="#agent" onClick={navigate("agent")}>
            <IconAgent />
            For AI agents
          </a>
        )}
        <a href="#rules" onClick={navigate("rules")}>
          <IconShield />
          Domain rules
        </a>
        <a href="#advanced" onClick={navigate("advanced")}>
          <IconWrench />
          Advanced
        </a>
      </nav>
      {error && (
        <p class="fx-notice fx-notice--error" role="alert">
          SplitSession could not load its containers: {error}
        </p>
      )}
      <main>
        <GeneralSection {...state("general")} />
        {__FULL__ && <BridgeSection {...state("agent")} />}
        <RulesSection containers={containers} {...state("rules")} />
        <AdvancedSection
          section={state("advanced")}
          open={advanced}
          onToggle={(key, open) =>
            setAdvanced((now) => ({ ...now, [key]: open }))
          }
          onChanged={() => void reload()}
        />
      </main>
      <footer class="opt-foot fx-secondary">
        SplitSession is free and open source.{" "}
        <a
          href="https://ko-fi.com/tomashdev/tip"
          target="_blank"
          rel="noopener noreferrer"
          data-testid="support-link"
        >
          Support development ♡
        </a>
      </footer>
    </div>
  );
};
