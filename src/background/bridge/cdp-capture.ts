/**
 * Tab screenshot capture through CDP: background capture, screencast fallback, and temporary tab activation when
 * Chrome has not painted an off-screen tab.
 */
import type { TabSession } from "./cdp";
import { inIsolated } from "./cdp-eval";

export interface Shot {
  data: string;
  path: "background" | "screencast" | "activated" | "visible";
  fullPage: boolean;
  clipped?: boolean;
}

const MAX_FULL_PAGE = 16_384;

async function screencastFrame(
  s: TabSession,
  format: "png" | "jpeg",
  quality: number,
): Promise<string | null> {
  const next = s.waitFor<{ data: string; sessionId: number }>(
    "Page.screencastFrame",
    2_500,
  );
  try {
    await s.send("Page.startScreencast", { format, quality, everyNthFrame: 1 });
  } catch {
    return null;
  }
  const frame = await next;
  if (frame)
    await s
      .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
      .catch(() => {});
  await s.send("Page.stopScreencast").catch(() => {});
  return frame?.data ?? null;
}

/** A picture of one flat colour of a page that does show something: what Chrome hands back for a tab it did not draw. */
async function looksBlank(
  s: TabSession,
  base64: string,
  format: string,
): Promise<boolean> {
  const g = globalThis as unknown as {
    createImageBitmap?: (b: Blob) => Promise<ImageBitmap>;
    OffscreenCanvas?: typeof OffscreenCanvas;
  };
  if (
    typeof g.createImageBitmap !== "function" ||
    typeof g.OffscreenCanvas !== "function"
  )
    return false;
  try {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const bitmap = await g.createImageBitmap(
      new Blob([bytes], { type: `image/${format}` }),
    );
    if (bitmap.width === 0 || bitmap.height === 0) return true;
    // Every pixel at full size (a sparse page is mostly one colour: a thumbnail would wash its text out).
    const scale = Math.min(
      1,
      Math.sqrt(8_000_000 / (bitmap.width * bitmap.height)),
    );
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new g.OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;
    ctx.drawImage(bitmap, 0, 0, w, h);
    const px = ctx.getImageData(0, 0, w, h).data;
    let uniform = true;
    for (let i = 4; i < px.length; i += 4) {
      if (px[i] !== px[0] || px[i + 1] !== px[1] || px[i + 2] !== px[2]) {
        uniform = false;
        break;
      }
    }
    if (!uniform) return false;
    // One colour: blank only if the page has something to show.
    return await inIsolated<boolean>(
      s,
      `function () { const b = document.body; return !!b && ((b.innerText || '').trim().length > 0 || document.images.length > 0); }`,
    ).catch(() => false);
  } catch {
    return false;
  }
}

/** Captures the tab without activating it when Chrome can. `activate` is the last resort (switches tabs for a moment). */
export async function capture(
  s: TabSession,
  o: {
    format: "png" | "jpeg";
    quality: number;
    fullPage: boolean;
    activate: () => Promise<() => Promise<void>>;
  },
): Promise<Shot> {
  const params: Record<string, unknown> = {
    format: o.format,
    ...(o.format === "jpeg" ? { quality: o.quality } : {}),
    fromSurface: true,
  };
  let clipped = false;
  if (o.fullPage) {
    const m = await s.send<{
      cssContentSize?: { width: number; height: number };
      contentSize: { width: number; height: number };
    }>("Page.getLayoutMetrics");
    const size = m.cssContentSize ?? m.contentSize;
    const height = Math.min(Math.ceil(size.height), MAX_FULL_PAGE);
    clipped = size.height > MAX_FULL_PAGE;
    params.clip = {
      x: 0,
      y: 0,
      width: Math.ceil(size.width),
      height,
      scale: 1,
    };
    params.captureBeyondViewport = true;
  }
  const result = (shot: string, path: Shot["path"]): Shot => ({
    data: shot,
    path,
    fullPage: o.fullPage,
    ...(clipped ? { clipped } : {}),
  });

  const direct = await s
    .send<{ data: string }>("Page.captureScreenshot", params, undefined, 8_000)
    .catch(() => null);
  if (direct && !(await looksBlank(s, direct.data, o.format)))
    return result(direct.data, "background");

  if (!o.fullPage) {
    const frame = await screencastFrame(s, o.format, o.quality);
    if (frame && !(await looksBlank(s, frame, o.format)))
      return result(frame, "screencast");
  }

  const restore = await o.activate();
  try {
    await new Promise((r) => setTimeout(r, 250));
    const shown = await s.send<{ data: string }>(
      "Page.captureScreenshot",
      params,
      undefined,
      8_000,
    );
    return result(shown.data, "activated");
  } finally {
    await restore();
  }
}
