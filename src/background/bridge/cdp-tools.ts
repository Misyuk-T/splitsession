/**
 * Barrel re-exporting the agent's CDP helpers split by domain: trusted input (`cdp-input.ts`), JS evaluation
 * (`cdp-eval.ts`), and screenshot capture (`cdp-capture.ts`).
 */
export { capture, type Shot } from "./cdp-capture";
export { bareExpression, type EvalOutcome, evaluate } from "./cdp-eval";
export {
  keys,
  mouseClick,
  mouseDrag,
  mouseMove,
  type Point,
  pressShortcut,
  setFilesByMarker,
  typeText,
} from "./cdp-input";
