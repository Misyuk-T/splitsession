import { useEffect, useState } from "preact/hooks";

import type { ContainerInfo } from "../../background/facet";
import {
  CONTAINER_HEX,
  type DomainRule,
  FALLBACK_DOMAIN,
  normalizeRuleDomain,
  type RuleAction,
  type SsoClear,
} from "../../core";
import { facetApi } from "../../engine/api-client";
import { Button, Dot } from "../components/Button";
import { More } from "../components/More";
import { Select } from "../components/Select";
import { TextField } from "../components/TextField";
import { describeError } from "../format";
import { IconShield } from "../icons";
import { Accordion, type SectionState } from "./Accordion";

const SSO_NONE = "none";
const SSO_OPTIONS = [
  { value: SSO_NONE, label: "Not a sign-in provider" },
  { value: "keep", label: "Sign-in provider: keep the session" },
  { value: "tab", label: "Sign-in provider: clear when the tab closes" },
  {
    value: "container",
    label: "Sign-in provider: clear when the container closes",
  },
  { value: "15s", label: "Sign-in provider: clear 15 seconds after leaving" },
  { value: "60s", label: "Sign-in provider: clear 60 seconds after leaving" },
];

const SSO_SHORT: Record<SsoClear, string> = {
  keep: "keeps the session",
  tab: "cleared when the tab closes",
  container: "cleared when the container closes",
  "15s": "cleared after 15 seconds",
  "60s": "cleared after 60 seconds",
};

const ACTIONS = [
  { value: "always", label: "Always open in a container" },
  { value: "ask", label: "Ask me every time" },
  { value: "plain", label: "Open outside containers" },
];
/** The rule for all other sites has no "ask"; it can open outside containers instead. */
const FALLBACK_ACTIONS = [
  { value: "always", label: "Always open in a container" },
  { value: "plain", label: "Open outside containers" },
];

export const RulesSection = ({
  containers,
  open,
  onToggle,
}: SectionState & {
  containers: ContainerInfo[] | null;
}) => {
  const [rules, setRules] = useState<DomainRule[] | null>(null);
  const [site, setSite] = useState("");
  const [chosenAction, setAction] = useState<RuleAction>("always");
  const [containerId, setContainerId] = useState<string | null>(null);
  const [sso, setSso] = useState<string>(SSO_NONE);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = async () => setRules(await facetApi.listDomainRules());
  useEffect(() => {
    load().catch((e) => setError(describeError(e)));
  }, []);

  const list = containers ?? [];
  const fallback = site.trim() === FALLBACK_DOMAIN;
  const actions = fallback ? FALLBACK_ACTIONS : ACTIONS;
  const action = actions.some((a) => a.value === chosenAction)
    ? chosenAction
    : "always";
  const checked = fallback
    ? ({ ok: true, domain: FALLBACK_DOMAIN } as const)
    : normalizeRuleDomain(site);
  const existing = checked.ok
    ? rules?.find((r) => r.domain === checked.domain)
    : undefined;
  const chosen = list.find((c) => c.id === containerId) ?? null;
  const needsContainer = action === "always";
  const valid = checked.ok && (!needsContainer || chosen !== null);
  const siteError =
    !checked.ok && (site.trim() !== "" || touched) ? checked.message : null;
  const siteHint = checked.ok
    ? existing
      ? `This replaces the existing rule for ${checked.domain}.`
      : fallback
        ? "Applies to every site that has no rule of its own."
        : `Applies to ${checked.domain} and all its subdomains.`
    : "For example github.com or reddit.com, or * for all other sites.";

  const submit = async () => {
    setTouched(true);
    if (!checked.ok || busy) return;
    if (needsContainer && !chosen) return;
    setBusy(true);
    setError(null);
    try {
      const rule: DomainRule = needsContainer
        ? {
            domain: checked.domain,
            action: "always",
            containerId: chosen!.id,
            ...(sso !== SSO_NONE && !fallback ? { sso: sso as SsoClear } : {}),
          }
        : { domain: checked.domain, action: action as "ask" | "plain" };
      await facetApi.setDomainRule(rule);
      await load();
      setNote(`Rule saved for ${checked.domain}.`);
      setSite("");
      setSso(SSO_NONE);
      setTouched(false);
      document.getElementById("rule-site")?.focus(); // ready for the next rule
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (rule: DomainRule) => {
    try {
      await facetApi.removeDomainRule(rule.domain);
      await load();
      setNote(`Rule for ${rule.domain} removed.`);
    } catch (e) {
      setError(describeError(e));
    }
  };

  const edit = (rule: DomainRule) => {
    setSite(rule.domain);
    setAction(rule.action);
    setContainerId(rule.containerId ?? null);
    setSso(rule.sso ?? SSO_NONE);
    setNote(null);
    document.getElementById("rule-site")?.focus();
  };

  return (
    <Accordion
      id="rules"
      title="Domain rules"
      icon={<IconShield />}
      open={open}
      onToggle={onToggle}
    >
      <div class="opt-lead">
        <p class="fx-secondary">Decide where a site opens.</p>
        <More id="more-rules" about="domain rules">
          <p>
            With “always open in”, a tab that goes to the site moves into that
            container; with “ask”, you choose each time. The rule for “*”
            applies to every site that has no rule of its own, and can open it
            in a container or outside containers. A tab that moves has already
            sent its first request from where it was, so that one request is not
            isolated.
          </p>
          <p>
            Mark a site other sites sign in with as a “sign-in provider”: a tab
            that a page sends there stays in its container, and only an address
            you type or a bookmark follows the rule. The setting also says when
            the provider’s cookies are cleared from the other containers.
          </p>
        </More>
      </div>

      <form
        class="opt-card opt-ruleform"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <TextField
          label="Site"
          value={site}
          onValue={(v) => {
            setSite(v);
            setNote(null);
          }}
          error={siteError}
          hint={siteHint}
          placeholder="github.com"
          inputMode="url"
          onBlur={() => setTouched(true)}
          sanitize={(raw) => raw.slice(0, 253)}
          id="rule-site"
        />
        <div class="opt-ruleform__row">
          <div class="opt-ruleform__col">
            <span class="fx-field__label" id="rule-action-label">
              What to do
            </span>
            <Select
              label="What to do"
              value={action}
              options={actions}
              onChange={(v) => setAction(v as RuleAction)}
            />
          </div>
          {needsContainer && (
            <div class="opt-ruleform__col">
              <span class="fx-field__label" id="rule-container-label">
                Container
              </span>
              <Select
                label="Container"
                value={containerId}
                options={list.map((c) => ({
                  value: c.id,
                  label: c.name,
                  dot: CONTAINER_HEX[c.color],
                }))}
                onChange={setContainerId}
                placeholder={
                  list.length === 0 ? "No containers yet" : "Choose a container"
                }
                emptyText="Create a container in the SplitSession popup first."
                invalid={touched && chosen === null}
              />
            </div>
          )}
          {needsContainer && !fallback && (
            <div class="opt-ruleform__col">
              <span class="fx-field__label" id="rule-sso-label">
                Sign-in provider
              </span>
              <Select
                label="Sign-in provider"
                value={sso}
                options={SSO_OPTIONS}
                onChange={setSso}
              />
            </div>
          )}
          <Button type="submit" variant="primary" disabled={!valid}>
            {existing ? "Replace rule" : "Add rule"}
          </Button>
        </div>
        {needsContainer && !fallback && sso !== SSO_NONE && sso !== "keep" && (
          <p class="fx-field__hint">
            Once a page in another container has taken a tab to this site, the
            site’s cookies are cleared there afterwards. That also signs out an
            account of your own in that container: choose “keep the session” if
            you use a second account of this site.
          </p>
        )}
        {error && (
          <p class="fx-notice fx-notice--error" role="alert">
            {error}
          </p>
        )}
      </form>

      <div class="fx-status" role="status" aria-live="polite">
        {note}
      </div>

      {rules === null ? (
        <p class="fx-secondary">Loading rules…</p>
      ) : rules.length === 0 ? (
        <p class="fx-secondary" data-testid="no-rules">
          No rules yet.
        </p>
      ) : (
        <ul class="opt-rules" aria-label="Domain rules">
          {rules.map((rule) => {
            const target =
              rule.action === "always"
                ? list.find((c) => c.id === rule.containerId)
                : undefined;
            return (
              <li key={rule.domain} class="opt-rule" data-testid="rule-row">
                <strong class="opt-rule__domain">
                  {rule.domain === FALLBACK_DOMAIN
                    ? "All other sites"
                    : rule.domain}
                </strong>
                <span class="opt-rule__action">
                  {rule.action === "ask" ? (
                    "Ask every time"
                  ) : rule.action === "plain" ? (
                    "Open outside containers"
                  ) : (
                    <>
                      {rule.sso
                        ? "Sign-in provider, opens in "
                        : "Always open in "}
                      {target ? (
                        <>
                          <Dot color={CONTAINER_HEX[target.color]} />{" "}
                          {target.name}
                        </>
                      ) : (
                        "a container that no longer exists"
                      )}
                      {rule.sso && `, ${SSO_SHORT[rule.sso]}`}
                    </>
                  )}
                </span>
                <Button
                  small
                  onClick={() => edit(rule)}
                  aria-label={`Edit the rule for ${rule.domain}`}
                >
                  Edit
                </Button>
                <Button
                  small
                  onClick={() => void remove(rule)}
                  aria-label={`Remove the rule for ${rule.domain}`}
                >
                  Remove
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </Accordion>
  );
};
