/* eslint-disable @typescript-eslint/no-explicit-any -- CDP event params are protocol JSON whose shape depends on the method */
/**
 * Pure per-tab telemetry recording for CDP sessions: console messages, exceptions, browser log entries, and network
 * requests with credential headers redacted. Kept separate from cdp.ts so the event reducer can be tested and reasoned
 * about without session lifecycle state.
 */

const BUFFER = 500;

export interface ConsoleEntry {
  seq: number;
  at: number;
  level: "error" | "warning" | "info" | "log" | "debug";
  source: "console" | "exception" | "browser";
  text: string;
  url?: string;
  line?: number;
}

export interface NetworkEntry {
  seq: number;
  at: number;
  requestId: string;
  method: string;
  url: string;
  type: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  fromCache?: boolean;
  failed?: string;
  bytes?: number;
  ms?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
}

/** What a tab recorded while SplitSession was attached to it; kept across detaches until the tab closes or the bridge goes off. */
export interface TabRecord {
  console: ConsoleEntry[];
  network: NetworkEntry[];
  byRequest: Map<string, NetworkEntry>;
  seq: number;
}

export function createTabRecord(): TabRecord {
  return { console: [], network: [], byRequest: new Map(), seq: 0 };
}

/** Headers that carry credentials are never recorded: they would show a container's (or the profile's) sessions. */
const SECRET_HEADERS =
  /^(cookie|set-cookie|set-cookie2|authorization|proxy-authorization|x-csrf-token|x-xsrf-token)$/i;

export function redactHeaders(
  headers: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers))
    out[name] = SECRET_HEADERS.test(name)
      ? "(hidden by SplitSession)"
      : String(value).slice(0, 500);
  return out;
}

function push<T>(list: T[], item: T): void {
  list.push(item);
  if (list.length > BUFFER) list.splice(0, list.length - BUFFER);
}

function consoleLevel(type: string): ConsoleEntry["level"] {
  if (type === "error" || type === "assert") return "error";
  if (type === "warning") return "warning";
  if (type === "info") return "info";
  if (type === "debug") return "debug";
  return "log";
}

/** A console argument as text: primitives by value, objects by their preview or description. */
export function remoteText(o: any): string {
  if (!o || typeof o !== "object") return String(o);
  if (o.type === "string") return String(o.value);
  if ("value" in o)
    return typeof o.value === "object"
      ? JSON.stringify(o.value)
      : String(o.value);
  if (o.unserializableValue) return String(o.unserializableValue);
  if (o.preview?.properties && o.type === "object" && o.subtype !== "error") {
    const inner = o.preview.properties
      .map((p: { name: string; value?: string }) =>
        o.subtype === "array" ? `${p.value}` : `${p.name}: ${p.value}`,
      )
      .join(", ");
    return o.subtype === "array"
      ? `[${inner}${o.preview.overflow ? ", …" : ""}]`
      : `{${inner}${o.preview.overflow ? ", …" : ""}}`;
  }
  return String(o.description ?? o.type);
}

/** Records one top-target Network, Runtime, or Log CDP event into `r` at timestamp `at`. */
export function recordCdpEvent(
  r: TabRecord,
  method: string,
  p: any,
  at: number,
): void {
  switch (method) {
    case "Network.requestWillBeSent": {
      const previous = r.byRequest.get(p.requestId);
      if (previous && p.redirectResponse) {
        previous.status = p.redirectResponse.status;
        previous.statusText = p.redirectResponse.statusText;
      }
      const entry: NetworkEntry = {
        seq: ++r.seq,
        at,
        requestId: String(p.requestId),
        method: String(p.request?.method ?? "GET"),
        url: String(p.request?.url ?? "").slice(0, 2000),
        type: String(p.type ?? "Other"),
        ...(p.request?.headers
          ? { requestHeaders: redactHeaders(p.request.headers) }
          : {}),
      };
      r.byRequest.set(entry.requestId, entry);
      push(r.network, entry);
      return;
    }
    case "Network.responseReceived": {
      const e = r.byRequest.get(p.requestId);
      if (!e) return;
      e.status = p.response?.status;
      e.statusText = p.response?.statusText;
      e.mimeType = p.response?.mimeType;
      e.fromCache = !!(
        p.response?.fromDiskCache ||
        p.response?.fromServiceWorker ||
        p.response?.fromPrefetchCache
      );
      if (p.response?.headers)
        e.responseHeaders = redactHeaders(p.response.headers);
      return;
    }
    case "Network.loadingFinished": {
      const e = r.byRequest.get(p.requestId);
      if (!e) return;
      e.bytes = p.encodedDataLength;
      e.ms = at - e.at;
      r.byRequest.delete(p.requestId);
      return;
    }
    case "Network.loadingFailed": {
      const e = r.byRequest.get(p.requestId);
      if (!e) return;
      e.failed = String(
        p.blockedReason
          ? `blocked: ${p.blockedReason}`
          : (p.errorText ?? "failed"),
      );
      e.ms = at - e.at;
      r.byRequest.delete(p.requestId);
      return;
    }
    case "Runtime.consoleAPICalled": {
      const frame = p.stackTrace?.callFrames?.[0];
      push(r.console, {
        seq: ++r.seq,
        at,
        level: consoleLevel(String(p.type)),
        source: "console",
        text: (p.args ?? []).map(remoteText).join(" ").slice(0, 4000),
        ...(frame?.url
          ? { url: String(frame.url), line: Number(frame.lineNumber) + 1 }
          : {}),
      });
      return;
    }
    case "Runtime.exceptionThrown": {
      const d = p.exceptionDetails ?? {};
      push(r.console, {
        seq: ++r.seq,
        at,
        level: "error",
        source: "exception",
        text: String(d.exception?.description ?? d.text ?? "exception").slice(
          0,
          4000,
        ),
        ...(d.url
          ? { url: String(d.url), line: Number(d.lineNumber) + 1 }
          : {}),
      });
      return;
    }
    case "Log.entryAdded": {
      const e = p.entry ?? {};
      push(r.console, {
        seq: ++r.seq,
        at,
        level:
          e.level === "verbose"
            ? "debug"
            : e.level === "warning"
              ? "warning"
              : e.level === "error"
                ? "error"
                : "info",
        source: "browser",
        text: String(e.text ?? "").slice(0, 4000),
        ...(e.url
          ? {
              url: String(e.url),
              ...(typeof e.lineNumber === "number"
                ? { line: e.lineNumber + 1 }
                : {}),
            }
          : {}),
      });
    }
  }
}
