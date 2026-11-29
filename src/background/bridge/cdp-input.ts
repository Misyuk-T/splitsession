/**
 * Trusted browser input through CDP: mouse clicks, moves, HTML5/pointer drags, keyboard shortcuts, text entry, and
 * file-input uploads.
 */
import { CdpError, type TabSession } from "./cdp";
import { isolatedContext } from "./cdp-eval";
import {
  charEvents,
  type KeyEvent,
  type Modifier,
  modifierMask,
  parseShortcut,
  shortcutEvents,
} from "./keys";

/** One input command, or the dialog it opened (the command itself then waits until the dialog is answered). */
async function input(
  s: TabSession,
  method: string,
  params: object,
): Promise<"ok" | "dialog"> {
  if (s.dialog) return "dialog";
  const stop = new AbortController();
  try {
    const dialog = s.waitFor(
      "Page.javascriptDialogOpening",
      60_000,
      undefined,
      undefined,
      stop.signal,
    );
    const done = s
      .send(method, params, undefined, 60_000)
      .then(() => "ok" as const);
    done.catch(() => {});
    return await Promise.race([
      done,
      dialog.then((d) =>
        d ? ("dialog" as const) : new Promise<never>(() => {}),
      ),
    ]);
  } finally {
    stop.abort();
  }
}

export interface Point {
  x: number;
  y: number;
}

export async function mouseClick(
  s: TabSession,
  p: Point,
  button: "left" | "right" | "middle",
  clickCount: number,
  modifiers: Modifier[],
): Promise<"ok" | "dialog"> {
  const mods = modifierMask(modifiers);
  if (
    (await input(s, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: p.x,
      y: p.y,
      modifiers: mods,
    })) === "dialog"
  )
    return "dialog";
  for (let i = 1; i <= clickCount; i++) {
    if (
      (await input(s, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: p.x,
        y: p.y,
        button,
        clickCount: i,
        modifiers: mods,
      })) === "dialog"
    )
      return "dialog";
    if (
      (await input(s, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: p.x,
        y: p.y,
        button,
        clickCount: i,
        modifiers: mods,
      })) === "dialog"
    )
      return "dialog";
  }
  return "ok";
}

export async function mouseMove(
  s: TabSession,
  p: Point,
): Promise<"ok" | "dialog"> {
  return input(s, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: p.x,
    y: p.y,
  });
}

/** Press at `from`, move in steps to `to`, release; an HTML5 drag that Chrome intercepts is completed with drag events. */
export async function mouseDrag(
  s: TabSession,
  from: Point,
  to: Point,
): Promise<"ok" | "dialog"> {
  let intercepting = false;
  try {
    await s.send("Input.setInterceptDrags", { enabled: true });
    intercepting = true;
  } catch {
    /* older Chrome: plain mouse events only */
  }
  try {
    const dragData = intercepting
      ? s.waitFor<{ data: unknown }>("Input.dragIntercepted", 1_500)
      : Promise.resolve(null);
    if (
      (await input(s, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: from.x,
        y: from.y,
      })) === "dialog"
    )
      return "dialog";
    if (
      (await input(s, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: from.x,
        y: from.y,
        button: "left",
        clickCount: 1,
      })) === "dialog"
    )
      return "dialog";
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      const x = from.x + ((to.x - from.x) * i) / steps;
      const y = from.y + ((to.y - from.y) * i) / steps;
      if (
        (await input(s, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x,
          y,
          button: "left",
          buttons: 1,
        })) === "dialog"
      )
        return "dialog";
      if (i === 1 && intercepting) {
        const got = await Promise.race([
          dragData,
          new Promise<null>((r) => setTimeout(() => r(null), 120)),
        ]);
        if (got) {
          // A native drag started (draggable element): Chrome hands the data to us; finish it with drag events.
          await s.send("Input.dispatchDragEvent", {
            type: "dragEnter",
            x: to.x,
            y: to.y,
            data: got.data,
          });
          await s.send("Input.dispatchDragEvent", {
            type: "dragOver",
            x: to.x,
            y: to.y,
            data: got.data,
          });
          await s.send("Input.dispatchDragEvent", {
            type: "drop",
            x: to.x,
            y: to.y,
            data: got.data,
          });
          return await input(s, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: to.x,
            y: to.y,
            button: "left",
            clickCount: 1,
          });
        }
      }
    }
    return await input(s, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: to.x,
      y: to.y,
      button: "left",
      clickCount: 1,
    });
  } finally {
    if (intercepting)
      await s
        .send("Input.setInterceptDrags", { enabled: false })
        .catch(() => {});
  }
}

export async function keys(
  s: TabSession,
  events: KeyEvent[],
): Promise<"ok" | "dialog"> {
  for (const e of events)
    if ((await input(s, "Input.dispatchKeyEvent", e)) === "dialog")
      return "dialog";
  return "ok";
}

export async function pressShortcut(
  s: TabSession,
  key: string,
  isMac: boolean,
  repeat = 1,
): Promise<"ok" | "dialog"> {
  let parsed;
  try {
    parsed = parseShortcut(key, isMac);
  } catch (error) {
    throw new CdpError((error as Error).message);
  }
  const events = shortcutEvents(parsed, isMac);
  for (let i = 0; i < repeat; i++)
    if ((await keys(s, events)) === "dialog") return "dialog";
  return "ok";
}

/**
 * Types like a user into the field that has the focus (page-dom.ts `prepareType` focused it and selected its content, or put the
 * caret at the end): `Input.insertText` for the whole text, or one key press per character with `slowly`.
 */
export async function typeText(
  s: TabSession,
  text: string,
  state: { empty: boolean },
  o: { append: boolean; slowly: boolean; submit: boolean; isMac: boolean },
): Promise<"ok" | "dialog"> {
  if (text === "") {
    if (
      !o.append &&
      !state.empty &&
      (await pressShortcut(s, "Backspace", o.isMac)) === "dialog"
    )
      return "dialog";
  } else if (o.slowly) {
    for (const c of text)
      if ((await keys(s, charEvents(c))) === "dialog") return "dialog";
  } else if ((await input(s, "Input.insertText", { text })) === "dialog")
    return "dialog";
  if (o.submit) return pressShortcut(s, "Enter", o.isMac);
  return "ok";
}

/** Finds the element carrying the marker attribute (page-dom.ts `mark`) in the top document or a same-origin frame. */
const findMarkedFn = `function (name) {
  const search = (doc, depth) => {
    const hit = doc.querySelector('[' + name + ']');
    if (hit) return hit;
    if (depth > 4) return null;
    for (const f of doc.querySelectorAll('iframe, frame')) {
      let inner = null;
      try { inner = f.contentDocument; } catch (e) {}
      const found = inner && search(inner, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return search(document, 0);
}`;

/** Hands local files to the <input type="file"> that carries the marker attribute. */
export async function setFilesByMarker(
  s: TabSession,
  marker: string,
  paths: string[],
): Promise<void> {
  const contextId = await isolatedContext(s);
  const found = await s.send<{
    result: { subtype?: string; objectId?: string };
  }>("Runtime.callFunctionOn", {
    functionDeclaration: findMarkedFn,
    executionContextId: contextId,
    arguments: [{ value: marker }],
    objectGroup: "facet-agent",
  });
  const objectId =
    found.result.subtype === "null" ? undefined : found.result.objectId;
  if (!objectId)
    throw new CdpError(
      "that file input is inside a frame of another site, which SplitSession cannot hand files to; use the frame's page directly",
    );
  try {
    await s.send("DOM.setFileInputFiles", { files: paths, objectId });
  } catch (error) {
    const message = (error as Error).message;
    if (/not allowed/i.test(message)) {
      throw new CdpError(
        'Chrome lets an extension hand local files to a page only when "Allow access to file URLs" is on for it: chrome://extensions > SplitSession > Details. Ask the user to switch it on.',
      );
    }
    throw new CdpError(`could not set the files: ${message}`);
  } finally {
    await s
      .send("Runtime.releaseObjectGroup", { objectGroup: "facet-agent" })
      .catch(() => {});
  }
}
