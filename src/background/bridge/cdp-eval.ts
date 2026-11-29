/**
 * CDP JavaScript evaluation: isolated-world helpers for internal DOM lookups, and MAIN-world `run_js` evaluation
 * (subject to no page CSP, running where SplitSession's cookie shim lives).
 */
import { CdpError, type TabSession } from "./cdp";

const ISOLATED_WORLD = "facet-agent";

// ------------------------------------------------------------------ isolated world

interface FrameCache {
  loaderId: string | null;
  frameId: string;
  contextId: number;
}
const isolatedCache = new WeakMap<TabSession, FrameCache>();

/** An execution context of our own in the top frame (the page's scripts cannot interfere with it). */
export async function isolatedContext(s: TabSession): Promise<number> {
  const cached = isolatedCache.get(s);
  if (cached && cached.loaderId === s.mainLoaderId) return cached.contextId;
  const tree = await s.send<{
    frameTree: { frame: { id: string; loaderId: string } };
  }>("Page.getFrameTree");
  const frameId = tree.frameTree.frame.id;
  const world = await s.send<{ executionContextId: number }>(
    "Page.createIsolatedWorld",
    { frameId, worldName: ISOLATED_WORLD, grantUniveralAccess: false },
  );
  s.mainLoaderId = tree.frameTree.frame.loaderId;
  isolatedCache.set(s, {
    loaderId: s.mainLoaderId,
    frameId,
    contextId: world.executionContextId,
  });
  return world.executionContextId;
}

/** Runs `fn(...args)` in our isolated world of the top frame and returns its JSON value. */
export async function inIsolated<T>(
  s: TabSession,
  fn: string,
  args: unknown[] = [],
): Promise<T> {
  let contextId = await isolatedContext(s);
  const call = () =>
    s.send<{
      result: { value?: unknown };
      exceptionDetails?: {
        exception?: { description?: string };
        text?: string;
      };
    }>("Runtime.callFunctionOn", {
      functionDeclaration: fn,
      executionContextId: contextId,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true,
    });
  let r;
  try {
    r = await call();
  } catch (error) {
    // The document changed under the cached context: make a new one, once.
    if (!/context|Cannot find/i.test(String((error as Error).message)))
      throw error;
    isolatedCache.delete(s);
    contextId = await isolatedContext(s);
    r = await call();
  }
  if (r.exceptionDetails)
    throw new CdpError(
      r.exceptionDetails.exception?.description?.split("\n")[0] ??
        r.exceptionDetails.text ??
        "script error",
    );
  return r.result.value as T;
}

// ------------------------------------------------------------------ run_js

export type EvalOutcome =
  | { ok: true; json: string | null; truncated: boolean }
  | { ok: false; name: string; message: string };

const serializeFn = `function (maxChars) {
  const seen = new WeakSet();
  let json;
  try {
    json = JSON.stringify(this, (key, v) => {
      if (typeof v === 'bigint') return v + 'n';
      if (typeof v === 'function') return '[Function ' + (v.name || 'anonymous') + ']';
      if (typeof v === 'symbol') return String(v);
      if (typeof Node !== 'undefined' && v instanceof Node) return '[' + v.nodeName + ']';
      if (typeof v === 'object' && v !== null) { if (seen.has(v)) return '[Circular]'; seen.add(v); }
      return v;
    });
  } catch (e) {
    return { error: 'result is not JSON-serialisable: ' + e.message };
  }
  if (json === undefined) json = 'null';
  return json.length > maxChars ? { json: json.slice(0, maxChars), truncated: true } : { json, truncated: false };
}`;

/** `code` without trailing semicolons and blank space, or null when nothing is left: the candidate for "a bare expression". */
export function bareExpression(code: string): string | null {
  const expr = code.trim().replace(/[;\s]+$/, "");
  return expr === "" ? null : expr;
}

interface RemoteObject {
  type: string;
  subtype?: string;
  className?: string;
  description?: string;
  value?: unknown;
  unserializableValue?: string;
  objectId?: string;
}

type EvalResponse = {
  result: RemoteObject;
  exceptionDetails?: {
    exception?: RemoteObject;
    text?: string;
    stackTrace?: unknown;
  };
};

/** A syntax error of the code itself (nothing ran), as opposed to a SyntaxError that running code threw (`JSON.parse('x')`). */
function isCompileError(r: EvalResponse): boolean {
  const d = r.exceptionDetails;
  const ex = d?.exception;
  return (
    !!d &&
    !d.stackTrace &&
    ex?.className === "SyntaxError" &&
    !/\n\s+at /.test(ex.description ?? "")
  );
}

function remotePreview(v: RemoteObject): string {
  if (v.value !== undefined)
    return typeof v.value === "string" ? v.value : JSON.stringify(v.value);
  if (v.unserializableValue !== undefined) return v.unserializableValue;
  return v.description ?? v.className ?? v.type;
}

/**
 * Evaluates `code` in the page's MAIN world; CDP evaluation is not subject to the page's CSP. `code` is a bare expression
 * (`document.title`, `({a: 1})`; its value comes back) or a function body (`return` gives the value back). Expression
 * first: when Chrome cannot compile the code as one (a compile error, so nothing has run), it is run as a body.
 */
export async function evaluate(
  s: TabSession,
  code: string,
  o: { awaitPromise: boolean; returnByValue: boolean; maxChars: number },
): Promise<EvalOutcome> {
  const wrap = (body: string) =>
    o.awaitPromise
      ? `(async () => {\n${body}\n})()`
      : `(() => {\n${body}\n})()`;
  const expr = bareExpression(code);
  const group = "facet-run";
  try {
    const run = (expression: string) =>
      s.send<EvalResponse>(
        "Runtime.evaluate",
        {
          expression,
          awaitPromise: o.awaitPromise,
          returnByValue: false,
          userGesture: true,
          objectGroup: group,
          replMode: false,
        },
        undefined,
        28_000,
      );
    let r = await run(wrap(expr === null ? code : `return (\n${expr}\n)`));
    if (expr !== null && isCompileError(r)) r = await run(wrap(code));
    if (r.exceptionDetails) {
      const ex = r.exceptionDetails.exception;
      const first = (
        ex?.description ??
        r.exceptionDetails.text ??
        "Error"
      ).split("\n")[0]!;
      const m = /^([A-Za-z]*Error|[A-Z][A-Za-z]+): (.*)$/s.exec(first);
      if (m) return { ok: false, name: m[1]!, message: m[2]! };
      if (ex && ex.type !== "object")
        return { ok: false, name: "Uncaught", message: remotePreview(ex) };
      return { ok: false, name: ex?.className ?? "Error", message: first };
    }
    const v = r.result;
    if (v.type === "undefined")
      return { ok: true, json: null, truncated: false };
    if (!o.returnByValue)
      return {
        ok: true,
        json: JSON.stringify(remotePreview(v)),
        truncated: false,
      };
    if (v.objectId) {
      const out = await s.send<{
        result: {
          value: { json?: string; truncated?: boolean; error?: string };
        };
      }>("Runtime.callFunctionOn", {
        functionDeclaration: serializeFn,
        objectId: v.objectId,
        arguments: [{ value: o.maxChars }],
        returnByValue: true,
      });
      const value = out.result.value;
      if (value.error)
        return { ok: false, name: "SerializeError", message: value.error };
      return {
        ok: true,
        json: value.json ?? "null",
        truncated: !!value.truncated,
      };
    }
    const json =
      v.unserializableValue !== undefined
        ? JSON.stringify(v.unserializableValue)
        : (JSON.stringify(v.value) ?? "null");
    return json.length > o.maxChars
      ? { ok: true, json: json.slice(0, o.maxChars), truncated: true }
      : { ok: true, json, truncated: false };
  } finally {
    await s
      .send("Runtime.releaseObjectGroup", { objectGroup: group })
      .catch(() => {});
  }
}
