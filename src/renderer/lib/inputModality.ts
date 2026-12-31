import { createFingerDetector, type CursorEvent } from "./fingerDetector";
import { isMacPlatform } from "./keyBindings";

const fingers = createFingerDetector();
/** True for a mouse press or scroll that a finger on a touchscreen Mac made. */
export const isFingerEvent = (event: CursorEvent) => isMacPlatform() && fingers.isFinger(event);
/** Marks the finger just recognised as handled, so its later scrolling cannot start a second gesture. */
export const claimFinger = () => fingers.claim();

/**
 * Marks the root with the last kind of pointer pressed (`data-input="touch"` for a finger or pen, `"mouse"` otherwise), so
 * controls that otherwise appear only on hover stay visible while someone works by touch. Opacity only: nothing reflows.
 * Also watches the cursor so `isFingerEvent` can recognise a touchscreen Mac's finger.
 */
export function installInputModality(doc: Document = document): void {
  const root = doc.documentElement;
  const mark = (input: "touch" | "mouse") => { if (root.dataset.input !== input) root.dataset.input = input; };
  doc.addEventListener("mousemove", (event) => fingers.move(event), { capture: true, passive: true });
  doc.addEventListener("pointerdown", (event) => {
    mark(event.pointerType === "touch" || event.pointerType === "pen" || isFingerEvent(event) ? "touch" : "mouse");
  }, { capture: true, passive: true });
  doc.addEventListener("wheel", (event) => { if (isFingerEvent(event)) mark("touch"); }, { capture: true, passive: true });
}
