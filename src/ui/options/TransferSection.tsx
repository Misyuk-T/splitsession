import { useRef, useState } from "preact/hooks";

import {
  type ExportFile,
  type ImportPlan,
  parseExport,
  planImport,
} from "../../core";
import { facetApi } from "../../engine/api-client";
import { Button } from "../components/Button";
import { Checkbox } from "../components/Toggle";
import { describeError, plural } from "../format";

interface Pending {
  fileName: string;
  file: ExportFile;
  plan: ImportPlan;
}

/** The body of the "Export and import" disclosure under Advanced. */
export const TransferBody = ({ onChanged }: { onChanged(): void }) => {
  const [includeJars, setIncludeJars] = useState(false);
  const [includeTabs, setIncludeTabs] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  const doExport = async () => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const file = await facetApi.exportData({ includeJars, includeTabs });
      const blob = new Blob([JSON.stringify(file, null, 2)], {
        type: "application/json",
      });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `splitsession-${includeJars ? "with-cookies-" : ""}${includeTabs ? "with-tabs-" : ""}${new Date().toISOString().slice(0, 10)}.json`;
      const tabCount = Object.values(file.tabs ?? {}).reduce(
        (n, list) => n + list.length,
        0,
      );
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
      setNote(
        `Exported ${plural(file.containers.length, "container")} and ${plural(file.rules.length + (file.moreRules?.length ?? 0), "rule")}${includeJars ? ", with cookies" : ""}${includeTabs ? `, with ${plural(tabCount, "tab")}` : ""}.`,
      );
    } catch (e) {
      setProblem(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const choose = async (file: File | undefined) => {
    setNote(null);
    setProblem(null);
    setPending(null);
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) {
      setProblem("That file is too large to be a SplitSession export.");
      return;
    }
    const parsed = parseExport(await file.text());
    if (!parsed.ok) {
      setProblem(parsed.error);
      return;
    }
    try {
      const [containers, rules] = await Promise.all([
        facetApi.listContainers(),
        facetApi.listDomainRules(),
      ]);
      setPending({
        fileName: file.name,
        file: parsed.file,
        plan: planImport(parsed.file, containers, rules),
      });
    } catch (e) {
      setProblem(describeError(e));
    }
  };

  const doImport = async () => {
    if (!pending || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const summary = await facetApi.importData(pending.file);
      setNote(
        `Imported: ${plural(summary.createdContainers, "container")} created, ${plural(summary.matchedContainers, "container")} already existed, ${plural(summary.rules, "rule")}${
          summary.cookies > 0 ? `, ${plural(summary.cookies, "cookie")}` : ""
        }${summary.tabs > 0 ? `, ${plural(summary.tabs, "saved tab")}` : ""}.`,
      );
      setPending(null);
      onChanged();
    } catch (e) {
      setProblem(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <p class="fx-secondary opt-lead">
        Back up or move your containers and rules. No cookies or tabs unless you
        ask.
      </p>

      <div class="opt-sub opt-sub--rows">
        <div class="opt-row">
          <div class="opt-row__split">
            <div class="opt-row__text">
              <h3>Export</h3>
              <span class="fx-secondary">
                Containers and domain rules, as a JSON file.
              </span>
              <span class="fx-secondary" data-testid="uninstall-note">
                Removing SplitSession deletes its containers and their sign-ins.
                Export first if you plan to reinstall.
              </span>
            </div>
            <Button variant="primary" onClick={() => void doExport()}>
              {includeJars ? "Export with cookies…" : "Export"}
            </Button>
          </div>
          <Checkbox
            label="Also include cookie jars (saved logins)"
            checked={includeJars}
            onChange={setIncludeJars}
            describedBy="jar-warning"
          />
          <Checkbox
            label="Also include tabs (open and saved)"
            checked={includeTabs}
            onChange={setIncludeTabs}
            describedBy="tabs-note"
          />
          {includeTabs && (
            <p
              id="tabs-note"
              class="opt-warn"
              role="note"
              data-testid="tabs-note"
            >
              The file will hold the addresses and titles of the tabs (up to 50
              per container). Some addresses carry private tokens. After an
              import the tabs are not opened: click the container in the popup.
            </p>
          )}
          {includeJars && (
            <p
              id="jar-warning"
              class="opt-warn"
              role="note"
              data-testid="jar-warning"
            >
              <strong>Careful.</strong> The jars hold live logins. Anyone who
              gets this file can sign in as you, no password needed. Keep it
              private and delete it when you are done.
            </p>
          )}
        </div>

        <div class="opt-row">
          <div class="opt-row__split">
            <div class="opt-row__text">
              <h3>Import</h3>
              <span class="fx-secondary">
                Containers match by name; rules for the same site are replaced.
              </span>
            </div>
            <Button onClick={() => picker.current?.click()}>
              Choose a file…
            </Button>
          </div>
          <input
            ref={picker}
            class="fx-sr-only"
            type="file"
            accept=".json,application/json"
            tabIndex={-1}
            aria-label="SplitSession export file"
            data-testid="import-file"
            onChange={(event) => {
              const input = event.currentTarget;
              void choose(input.files?.[0]).finally(() => (input.value = ""));
            }}
          />

          {pending && (
            <div
              class="opt-plan"
              role="region"
              aria-label="What the import will do"
              data-testid="import-plan"
            >
              <p>
                <strong>{pending.fileName}</strong> will:
              </p>
              <ul>
                <li>
                  create {plural(pending.plan.create.length, "container")}
                  {pending.plan.create.length > 0 && (
                    <span class="fx-secondary">
                      {" "}
                      ({pending.plan.create.map((c) => c.name).join(", ")})
                    </span>
                  )}
                </li>
                <li>
                  keep {plural(pending.plan.match.length, "container")} you
                  already have
                </li>
                <li>
                  set {plural(pending.plan.rules, "domain rule")}
                  {pending.plan.replacedRules > 0 && (
                    <span class="fx-secondary">
                      {" "}
                      ({pending.plan.replacedRules} replace existing)
                    </span>
                  )}
                </li>
                {pending.plan.tabs > 0 && (
                  <li>
                    save {plural(pending.plan.tabs, "tab")} for{" "}
                    {plural(pending.plan.tabContainers, "container")}
                    <span class="fx-secondary">
                      {" "}
                      (they replace saved tabs there; nothing is opened until
                      you click the container)
                    </span>
                  </li>
                )}
                {pending.plan.cookies > 0 && (
                  <li>
                    <strong>
                      add {plural(pending.plan.cookies, "cookie")}
                    </strong>{" "}
                    to {plural(pending.plan.jarContainers, "container")}: this
                    file contains saved logins
                  </li>
                )}
              </ul>
              <div class="opt-actions">
                <Button onClick={() => setPending(null)}>Cancel</Button>
                <Button variant="primary" onClick={() => void doImport()}>
                  Import
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>

      {problem && (
        <p
          class="fx-notice fx-notice--error"
          role="alert"
          data-testid="transfer-error"
        >
          {problem}
        </p>
      )}
      <div
        class="fx-status"
        role="status"
        aria-live="polite"
        data-testid="transfer-status"
      >
        {note}
      </div>
    </>
  );
};
