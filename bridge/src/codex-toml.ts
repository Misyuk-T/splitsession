// Line-by-line TOML scanner and editor for Codex's `config.toml`, keeping comments and other tables byte for byte.
import { existsSync, readFileSync } from "node:fs";

import {
  ConfigError,
  deepEqual,
  MCP_NAME,
  type Outcome,
  writeAtomic,
  type WriteCtx,
} from "./config-io";

export function codexTable(node: string, entry: string): string[] {
  return [
    `[mcp_servers.${MCP_NAME}]`,
    `command = ${JSON.stringify(node)}`,
    `args = ${JSON.stringify([entry, "mcp"])}`,
  ];
}

interface Header {
  path: string[];
  array: boolean;
}

function findBasicEnd(line: string, from: number): number {
  for (let i = from; i < line.length; i += 1) {
    if (line[i] === "\\") i += 1;
    else if (line[i] === '"') return i;
  }
  return -1;
}

/** Parses `[a.b."c d"]` / `[[a.b]]` (with an optional comment); null when the line is not a table header. */
function parseHeader(line: string): Header | null {
  let i = 0;
  const ws = () => {
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  };
  ws();
  if (line[i] !== "[") return null;
  i += 1;
  const array = line[i] === "[";
  if (array) i += 1;
  const keys: string[] = [];
  for (;;) {
    ws();
    const c = line[i];
    if (c === '"' || c === "'") {
      const end =
        c === '"' ? findBasicEnd(line, i + 1) : line.indexOf("'", i + 1);
      if (end === -1) return null;
      const raw = line.slice(i + 1, end);
      if (c === "'") keys.push(raw);
      else {
        try {
          keys.push(JSON.parse(`"${raw}"`) as string);
        } catch {
          return null;
        }
      }
      i = end + 1;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(line.slice(i));
      if (!m) return null;
      keys.push(m[0]);
      i += m[0].length;
    }
    ws();
    if (line[i] === ".") {
      i += 1;
      continue;
    }
    break;
  }
  if (line[i] !== "]") return null;
  i += 1;
  if (array) {
    if (line[i] !== "]") return null;
    i += 1;
  }
  ws();
  if (i < line.length && line[i] !== "#") return null;
  return { path: keys, array };
}

interface LineInfo {
  header: Header | null;
  /** The table in effect on this line (a header line belongs to its own table). */
  table: string[];
  /** A key/value line (not blank, not a comment, not a header). */
  keyLine: boolean;
}

/** Classifies lines, ignoring header-looking text inside multi-line strings and multi-line arrays/inline tables. */
function scanToml(lines: string[]): LineInfo[] {
  const infos: LineInfo[] = [];
  let table: string[] = [];
  let multi: '"""' | "'''" | null = null;
  let depth = 0;
  for (const line of lines) {
    const startsClean = multi === null && depth === 0;
    const header = startsClean ? parseHeader(line) : null;
    if (header) {
      table = header.path;
      infos.push({ header, table, keyLine: false });
      continue;
    }
    const t = line.trim();
    infos.push({
      header: null,
      table,
      keyLine: startsClean && t !== "" && !t.startsWith("#"),
    });
    // Advance the string/bracket state over this line.
    let i = 0;
    while (i < line.length) {
      if (multi) {
        const end = line.indexOf(multi, i);
        if (end === -1) break;
        i = end + 3;
        multi = null;
        continue;
      }
      const c = line[i];
      if (c === "#") break;
      if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
        multi = line.slice(i, i + 3) as '"""' | "'''";
        i += 3;
      } else if (c === '"') {
        const end = findBasicEnd(line, i + 1);
        i = end === -1 ? line.length : end + 1;
      } else if (c === "'") {
        const end = line.indexOf("'", i + 1);
        i = end === -1 ? line.length : end + 1;
      } else {
        if (c === "[" || c === "{") depth += 1;
        else if ((c === "]" || c === "}") && depth > 0) depth -= 1;
        i += 1;
      }
    }
  }
  return infos;
}

const isOurs = (p: string[]) =>
  p.length >= 2 && p[0] === "mcp_servers" && p[1] === MCP_NAME;

interface TomlParts {
  eol: string;
  lines: string[];
  infos: LineInfo[];
  hadNewline: boolean;
}

function splitToml(text: string): TomlParts {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const hadNewline = lines.length > 1 && lines[lines.length - 1] === "";
  if (hadNewline || text === "") lines.pop();
  return { eol, lines, infos: scanToml(lines), hadNewline };
}

function joinToml(p: TomlParts, lines: string[]): string {
  return lines.length === 0 ? "" : lines.join(p.eol) + p.eol;
}

/** [start, end) of each table named mcp_servers.splitsession (index 0 = the table itself) and its sub-tables. */
function ourRanges(p: TomlParts) {
  const headers = p.infos
    .map((info, index) => ({ info, index }))
    .filter((h) => h.info.header);
  const rangeOf = (index: number) => {
    const next = headers.find((h) => h.index > index);
    let end = next ? next.index : p.lines.length;
    // Blank lines, and comment lines right before the next header (they describe that header), are not ours.
    while (end - 1 > index) {
      const t = (p.lines[end - 1] ?? "").trim();
      if (t === "" || (next && t.startsWith("#"))) end -= 1;
      else break;
    }
    return [index, end] as const;
  };
  const main = headers.find(
    (h) =>
      !h.info.header?.array &&
      h.info.header?.path.length === 2 &&
      isOurs(h.info.header.path),
  );
  const subs = headers.filter(
    (h) => isOurs(h.info.header?.path ?? []) && h !== main,
  );
  return {
    main: main ? rangeOf(main.index) : undefined,
    subs: subs.map((h) => rangeOf(h.index)),
  };
}

/** True when `splitsession` is defined some way this editor does not handle (inline table, dotted keys). */
function hasForeignDefinition(p: TomlParts): boolean {
  return p.infos.some((info, i) => {
    if (!info.keyLine) return false;
    const line = p.lines[i] ?? "";
    if (info.table.length === 1 && info.table[0] === "mcp_servers")
      return /^\s*("splitsession"|'splitsession'|splitsession)\s*[=.]/.test(
        line,
      );
    if (info.table.length === 0)
      return /^\s*mcp_servers\s*\.\s*("splitsession"|'splitsession'|splitsession)\b/.test(
        line,
      );
    return false;
  });
}

/** Adds or replaces `[mcp_servers.splitsession]` (sub-tables the user added stay). */
export function upsertCodexToml(text: string, table: string[]): string {
  const p = splitToml(text);
  if (hasForeignDefinition(p))
    throw new ConfigError(
      `${MCP_NAME} is defined in config.toml in a form this installer does not edit (inline table or dotted keys), so it was not changed`,
    );
  const { main } = ourRanges(p);
  const out = [...p.lines];
  if (main) {
    out.splice(main[0], main[1] - main[0], ...table);
  } else {
    if (out.length > 0 && (out[out.length - 1] ?? "").trim() !== "")
      out.push("");
    out.push(...table);
  }
  return joinToml(p, out);
}

/** Removes the table and its sub-tables. Returns the text unchanged when there is none. */
export function removeCodexToml(text: string): string {
  const p = splitToml(text);
  const { main, subs } = ourRanges(p);
  const ranges = [...(main ? [main] : []), ...subs].sort((a, b) => b[0] - a[0]);
  if (ranges.length === 0) return text;
  const out = [...p.lines];
  for (const [start, end] of ranges) {
    let from = start;
    // Take one blank separator line with it when that leaves no double gap.
    if (
      from > 0 &&
      (out[from - 1] ?? "").trim() === "" &&
      (end >= out.length || (out[end] ?? "").trim() === "")
    )
      from -= 1;
    out.splice(from, end - from);
  }
  return joinToml(p, out);
}

/** command/args of the splitsession table, when present. */
export function readCodexEntry(
  text: string,
): { command?: string; args?: string[] } | undefined {
  const p = splitToml(text);
  const { main } = ourRanges(p);
  if (!main) return undefined;
  const body = p.lines.slice(main[0] + 1, main[1]);
  const result: { command?: string; args?: string[] } = {};
  const cmd = body.find((l) => /^\s*command\s*=/.test(l));
  if (cmd) {
    try {
      const v: unknown = JSON.parse(cmd.replace(/^\s*command\s*=\s*/, ""));
      if (typeof v === "string") result.command = v;
    } catch {
      /* a literal string or odd quoting: reported as present without details */
    }
  }
  const at = body.findIndex((l) => /^\s*args\s*=/.test(l));
  if (at !== -1) {
    let joined = (body[at] ?? "").replace(/^\s*args\s*=\s*/, "");
    for (
      let i = at + 1;
      i < body.length && !/\]\s*(#.*)?$/.test(joined);
      i += 1
    )
      joined += (body[i] ?? "").replace(/#.*$/, "");
    try {
      const v: unknown = JSON.parse(joined.replace(/,\s*\]/, "]"));
      if (Array.isArray(v) && v.every((x) => typeof x === "string"))
        result.args = v as string[];
    } catch {
      /* ignore */
    }
  }
  return result;
}

export function registerCodexFile(
  file: string,
  ctx: WriteCtx & { node: string; entry: string },
): Outcome {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const table = codexTable(ctx.node, ctx.entry);
  const current = readCodexEntry(text);
  if (
    current?.command === ctx.node &&
    deepEqual(current.args, [ctx.entry, "mcp"])
  )
    return { status: "unchanged", file };
  const next = upsertCodexToml(text, table);
  const backup = writeAtomic(file, next, ctx);
  return { status: current ? "updated" : "added", file, backup };
}

export function unregisterCodexFile(file: string, ctx: WriteCtx): Outcome {
  if (!existsSync(file)) return { status: "absent", file };
  const text = readFileSync(file, "utf8");
  const next = removeCodexToml(text);
  if (next === text) return { status: "absent", file };
  return { status: "removed", file, backup: writeAtomic(file, next, ctx) };
}
