// Atomic file writes with timestamped backups, plus JSON config reading and entry upserting/removal.
// Every edit touches only the `splitsession` entry and keeps the file's original indent and trailing newline.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export const MCP_NAME = "splitsession";

/** An expected, explainable failure (an unreadable or unusual config file). */
export class ConfigError extends Error {}

export interface WriteCtx {
  now: () => Date;
}

export interface Outcome {
  status: "added" | "updated" | "unchanged" | "removed" | "absent";
  file: string;
  backup?: string;
}

export interface JsonDoc {
  value: Record<string, unknown>;
  indent: string;
  newline: boolean;
  existed: boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const stamp = (d: Date) =>
  d.toISOString().replace(/[-:]/g, "").replace(".", "");

/** Backs up the current file (if any) and replaces it atomically with `text`. Returns the backup path. */
export function writeAtomic(
  file: string,
  text: string,
  ctx: WriteCtx,
): string | undefined {
  const target = existsSync(file) ? realpathSync(file) : file; // a symlinked dotfile stays a symlink
  let backup: string | undefined;
  let mode = 0o600;
  if (existsSync(target)) {
    mode = statSync(target).mode & 0o777;
    backup = `${target}.bak-${stamp(ctx.now())}`;
    copyFileSync(target, backup);
  } else {
    mkdirSync(path.dirname(target), { recursive: true });
  }
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode });
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  return backup;
}

/** Reads a JSON object file. Missing or empty is an empty object. Comments, syntax errors and non-objects throw. */
export function readJsonDoc(file: string): JsonDoc {
  if (!existsSync(file))
    return { value: {}, indent: "  ", newline: true, existed: false };
  const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  if (raw.trim() === "")
    return { value: {}, indent: "  ", newline: true, existed: true };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ConfigError(
      `${file} is not plain JSON (comments or a syntax error?), so it was not changed`,
    );
  }
  if (!isObject(value))
    throw new ConfigError(
      `${file} does not hold a JSON object, so it was not changed`,
    );
  const indent = /^([ \t]+)"/m.exec(raw)?.[1] ?? "  ";
  return { value, indent, newline: raw.endsWith("\n"), existed: true };
}

function serversOf(doc: JsonDoc, key: string, file: string) {
  const v = doc.value[key];
  if (v === undefined) return undefined;
  if (!isObject(v))
    throw new ConfigError(
      `"${key}" in ${file} is not an object, so it was not changed`,
    );
  return v;
}

/** The `splitsession` entry of a JSON config, or undefined. */
export function readJsonEntry(
  file: string,
  key: string,
): Record<string, unknown> | undefined {
  const entry = serversOf(readJsonDoc(file), key, file)?.[MCP_NAME];
  return isObject(entry) ? entry : undefined;
}

function writeJson(file: string, doc: JsonDoc, ctx: WriteCtx) {
  const text =
    JSON.stringify(doc.value, null, doc.indent) + (doc.newline ? "\n" : "");
  return writeAtomic(file, text, ctx);
}

export function registerJson(
  file: string,
  key: string,
  entry: Record<string, unknown>,
  ctx: WriteCtx,
): Outcome {
  const doc = readJsonDoc(file);
  const servers = serversOf(doc, key, file) ?? {};
  const current = servers[MCP_NAME];
  if (deepEqual(current, entry)) return { status: "unchanged", file };
  servers[MCP_NAME] = entry;
  doc.value[key] = servers;
  const backup = writeJson(file, doc, ctx);
  return {
    status: current === undefined ? "added" : "updated",
    file,
    backup,
  };
}

export function unregisterJson(
  file: string,
  key: string,
  ctx: WriteCtx,
): Outcome {
  if (!existsSync(file)) return { status: "absent", file };
  const doc = readJsonDoc(file);
  const servers = serversOf(doc, key, file);
  if (!servers || !(MCP_NAME in servers)) return { status: "absent", file };
  delete servers[MCP_NAME];
  return { status: "removed", file, backup: writeJson(file, doc, ctx) };
}
