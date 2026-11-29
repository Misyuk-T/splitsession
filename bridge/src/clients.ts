// Registering the MCP server (`<node> <host copy> mcp`) with AI clients, and taking it out again. Pure text edits
// (JSON in config-io.ts, TOML in codex-toml.ts) are separate from client status/registration here so tests can drive
// both with a temporary HOME.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  codexTable,
  readCodexEntry,
  registerCodexFile,
  removeCodexToml,
  unregisterCodexFile,
  upsertCodexToml,
} from "./codex-toml";
import {
  ConfigError,
  deepEqual,
  MCP_NAME,
  type Outcome,
  readJsonDoc,
  readJsonEntry,
  registerJson,
  unregisterJson,
} from "./config-io";
import { appSupport } from "./paths";

export {
  codexTable,
  ConfigError,
  MCP_NAME,
  type Outcome,
  readCodexEntry,
  readJsonDoc,
  readJsonEntry,
  registerJson,
  removeCodexToml,
  unregisterJson,
  upsertCodexToml,
};

export const CLIENT_KEYS = [
  "claude",
  "codex",
  "cursor",
  "claude-desktop",
  "gemini",
  "vscode",
] as const;
export type ClientKey = (typeof CLIENT_KEYS)[number];
export const CLIENT_LABEL: Record<ClientKey, string> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  "claude-desktop": "Claude Desktop",
  gemini: "Gemini CLI",
  vscode: "VS Code",
};

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}
export type Runner = (command: string, args: string[]) => RunResult;

export const defaultRunner: Runner = (command, args) => {
  const r = spawnSync(command, args, { encoding: "utf8", timeout: 30_000 });
  return {
    status: r.error ? null : r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
};

export interface ClientCtx {
  home: string;
  platform: string;
  /** Environment variables (CODEX_HOME, CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME). */
  penv: NodeJS.ProcessEnv;
  node: string;
  /** The host copy the clients start: `<node> <entry> mcp`. */
  entry: string;
  run: Runner;
  log: (line: string) => void;
  now: () => Date;
}

// ----- where each client keeps its configuration -------------------------------------------------------------------

export interface ClientPaths {
  /** Claude Code's user-scope settings (read to see what is registered; written only by `claude mcp`). */
  claudeJson: string;
  codex: string;
  cursor: string;
  /** macOS only. */
  claudeDesktop: string | null;
  gemini: string;
  vscode: string | null;
}

export function clientPaths(
  home: string,
  plat: string,
  penv: NodeJS.ProcessEnv,
): ClientPaths {
  const abs = (v: string | undefined) =>
    v && path.isAbsolute(v) ? v : undefined;
  const support = appSupport(home, plat, penv);
  return {
    claudeJson: path.join(abs(penv.CLAUDE_CONFIG_DIR) ?? home, ".claude.json"),
    codex: path.join(
      abs(penv.CODEX_HOME) ?? path.join(home, ".codex"),
      "config.toml",
    ),
    cursor: path.join(home, ".cursor", "mcp.json"),
    claudeDesktop:
      plat === "darwin"
        ? path.join(support, "Claude", "claude_desktop_config.json")
        : null,
    gemini: path.join(home, ".gemini", "settings.json"),
    vscode: path.join(support, "Code", "User", "mcp.json"),
  };
}

function clientFile(client: ClientKey, paths: ClientPaths): string | null {
  return {
    claude: paths.claudeJson,
    codex: paths.codex,
    cursor: paths.cursor,
    "claude-desktop": paths.claudeDesktop,
    gemini: paths.gemini,
    vscode: paths.vscode,
  }[client];
}

// ----- what is written ---------------------------------------------------------------------------------------------

/** The JSON object each client stores under its servers key. */
export function jsonEntry(
  client: ClientKey,
  node: string,
  entry: string,
): Record<string, unknown> {
  const base = { command: node, args: [entry, "mcp"] };
  return client === "vscode" ? { type: "stdio", ...base } : base;
}

/** Key that holds the servers: `servers` in VS Code, `mcpServers` elsewhere. */
export const serversKey = (client: ClientKey): string =>
  client === "vscode" ? "servers" : "mcpServers";

// ----- per client --------------------------------------------------------------------------------------------------

export type RegistrationState =
  "registered" | "stale" | "absent" | "unreadable";

export interface ClientStatus {
  state: RegistrationState;
  /** Where it was looked for / what it points at. */
  detail: string;
}

const ok = (r: RunResult) => r.status === 0;

function describeEntry(command: unknown, args: unknown): string {
  const a = Array.isArray(args) ? args.map(String) : [];
  return [command, ...a].filter((x) => typeof x === "string").join(" ");
}

/** Whether the client is installed here (a cheap check; used for the interactive default only). */
export function detectClient(client: ClientKey, ctx: ClientCtx): boolean {
  const paths = clientPaths(ctx.home, ctx.platform, ctx.penv);
  if (client === "claude") return ok(ctx.run("claude", ["--version"]));
  if (client === "codex")
    return (
      ok(ctx.run("codex", ["--version"])) ||
      existsSync(path.dirname(paths.codex))
    );
  const file = clientFile(client, paths);
  return file !== null && existsSync(path.dirname(file));
}

/** Read-only: is `splitsession` registered with this client, and does it point at the current host copy? */
export function clientStatus(client: ClientKey, ctx: ClientCtx): ClientStatus {
  const paths = clientPaths(ctx.home, ctx.platform, ctx.penv);
  const judge = (
    file: string,
    command: unknown,
    args: unknown,
  ): ClientStatus => ({
    state:
      Array.isArray(args) && args[0] === ctx.entry && args[1] === "mcp"
        ? "registered"
        : "stale",
    detail: `${describeEntry(command, args)} (${file})`,
  });
  try {
    const file = clientFile(client, paths);
    if (!file)
      return { state: "absent", detail: "not available on this system" };
    if (!existsSync(file)) return { state: "absent", detail: file };
    if (client === "codex") {
      const entry = readCodexEntry(readFileSync(file, "utf8"));
      return entry
        ? judge(file, entry.command, entry.args)
        : { state: "absent", detail: file };
    }
    const entry = readJsonEntry(file, serversKey(client));
    return entry
      ? judge(file, entry.command, entry.args)
      : { state: "absent", detail: file };
  } catch (error) {
    return {
      state: "unreadable",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface RegisterResult {
  ok: boolean;
  /** A one-line message for the log. */
  message: string;
  outcome?: Outcome;
}

const done = (label: string, o: Outcome): string => {
  const what =
    o.status === "unchanged"
      ? "already registered, unchanged"
      : o.status === "added"
        ? "registered"
        : "updated";
  return `${label}: ${what} in ${o.file}${o.backup ? ` (backup: ${o.backup})` : ""}`;
};

function viaCli(
  ctx: ClientCtx,
  command: string,
  remove: string[],
  add: string[],
): RunResult {
  // Idempotent: an older registration (another node, another path) is replaced. Removing a missing one fails; that is fine.
  ctx.run(command, remove);
  return ctx.run(command, add);
}

/** The `splitsession` entry of a JSON file, ignoring unreadable files (the CLI path then decides). */
function safeEntry(file: string, key: string) {
  try {
    return readJsonEntry(file, key);
  } catch {
    return undefined;
  }
}

export function registerClient(
  client: ClientKey,
  ctx: ClientCtx,
): RegisterResult {
  const label = CLIENT_LABEL[client];
  const paths = clientPaths(ctx.home, ctx.platform, ctx.penv);
  const fail = (message: string): RegisterResult => ({
    ok: false,
    message: `${label}: ${message}`,
  });
  try {
    if (client === "claude") {
      if (!ok(ctx.run("claude", ["--version"])))
        return fail(
          "the claude command was not found on PATH, so it was not registered.",
        );
      const current = existsSync(paths.claudeJson)
        ? safeEntry(paths.claudeJson, "mcpServers")
        : undefined;
      if (
        current?.command === ctx.node &&
        deepEqual(current.args, [ctx.entry, "mcp"])
      )
        return {
          ok: true,
          message: `${label}: already registered (user scope), unchanged.`,
        };
      const added = viaCli(
        ctx,
        "claude",
        ["mcp", "remove", "--scope", "user", MCP_NAME],
        [
          "mcp",
          "add",
          "--scope",
          "user",
          MCP_NAME,
          "--",
          ctx.node,
          ctx.entry,
          "mcp",
        ],
      );
      return added.status === 0
        ? {
            ok: true,
            message: `${label}: registered the "${MCP_NAME}" MCP server (user scope).`,
          }
        : fail(
            `\`claude mcp add\` failed${added.stderr ? `: ${added.stderr.trim()}` : ""}.`,
          );
    }

    if (client === "codex") {
      const file = paths.codex;
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";
      const current = readCodexEntry(text);
      if (
        current?.command === ctx.node &&
        deepEqual(current.args, [ctx.entry, "mcp"])
      )
        return {
          ok: true,
          message: `${label}: already registered in ${file}, unchanged.`,
        };
      if (ok(ctx.run("codex", ["mcp", "add", "--help"]))) {
        const added = viaCli(
          ctx,
          "codex",
          ["mcp", "remove", MCP_NAME],
          ["mcp", "add", MCP_NAME, "--", ctx.node, ctx.entry, "mcp"],
        );
        if (added.status === 0)
          return {
            ok: true,
            message: `${label}: registered the "${MCP_NAME}" MCP server (codex mcp add).`,
          };
        ctx.log(
          `${label}: \`codex mcp add\` failed${added.stderr ? `: ${added.stderr.trim()}` : ""}; editing ${file} instead.`,
        );
      }
      const outcome = registerCodexFile(file, ctx);
      return { ok: true, message: done(label, outcome), outcome };
    }

    const file = clientFile(client, paths);
    if (!file) return fail("not available on this system.");
    const outcome = registerJson(
      file,
      serversKey(client),
      jsonEntry(client, ctx.node, ctx.entry),
      ctx,
    );
    return { ok: true, message: done(label, outcome), outcome };
  } catch (error) {
    return fail(`${error instanceof Error ? error.message : String(error)}.`);
  }
}

const removedText = (label: string, o: Outcome): string =>
  o.status === "removed"
    ? `${label}: removed "${MCP_NAME}" from ${o.file}${o.backup ? ` (backup: ${o.backup})` : ""}.`
    : `${label}: not registered.`;

export function unregisterClient(client: ClientKey, ctx: ClientCtx): string {
  const label = CLIENT_LABEL[client];
  const paths = clientPaths(ctx.home, ctx.platform, ctx.penv);
  try {
    if (client === "claude") {
      if (!safeEntry(paths.claudeJson, "mcpServers"))
        return `${label}: not registered.`;
      if (!ok(ctx.run("claude", ["--version"])))
        return `${label}: registered, but the claude command was not found; run: claude mcp remove --scope user ${MCP_NAME}`;
      const r = ctx.run("claude", [
        "mcp",
        "remove",
        "--scope",
        "user",
        MCP_NAME,
      ]);
      return r.status === 0
        ? `${label}: removed the "${MCP_NAME}" MCP server.`
        : `${label}: \`claude mcp remove\` failed${r.stderr ? `: ${r.stderr.trim()}` : ""}.`;
    }
    if (client === "codex") {
      const file = paths.codex;
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";
      if (!readCodexEntry(text)) return `${label}: not registered.`;
      if (ok(ctx.run("codex", ["mcp", "add", "--help"]))) {
        const r = ctx.run("codex", ["mcp", "remove", MCP_NAME]);
        if (r.status === 0)
          return `${label}: removed the "${MCP_NAME}" MCP server.`;
      }
      return removedText(label, unregisterCodexFile(file, ctx));
    }
    const file = clientFile(client, paths);
    if (!file) return `${label}: not available on this system.`;
    return removedText(label, unregisterJson(file, serversKey(client), ctx));
  } catch (error) {
    return `${label}: ${error instanceof Error ? error.message : String(error)}.`;
  }
}
