type CursorMove = { clientX: number; clientY: number; movementX: number; movementY: number; timeStamp: number };
export type CursorEvent = { clientX: number; clientY: number; timeStamp: number };

/** How long after the cursor jumps to a finger that finger's press or scroll arrives, and how close it lands, in ms and px. */
const FINGER_WITHIN_MS = 250;
const FINGER_SAME_PX = 2;

/**
 * A touchscreen Mac gives Chromium no touches. It moves the cursor to the finger and then sends mouse buttons (a tap,
 * or a long press as a right button) or, for a dragging finger, scrolling that leaves the cursor where the finger
 * landed. The move to the finger is a lone jump with no movement, which a mouse or trackpad does not make, so it marks
 * the press or scroll that follows as a finger's. Any real movement afterwards means a mouse or trackpad has taken over.
 */
export function createFingerDetector() {
  let last: { x: number; y: number } | null = null;
  let jump: { x: number; y: number; at: number } | null = null;
  let jumpedAt = -Infinity;
  return {
    move(event: CursorMove) {
      const moved = !last || Math.hypot(event.clientX - last.x, event.clientY - last.y) > FINGER_SAME_PX;
      last = { x: event.clientX, y: event.clientY };
      if (event.movementX !== 0 || event.movementY !== 0) { jump = null; jumpedAt = -Infinity; return; }
      if (!moved) return;
      // Remote desktops and virtual machines place the cursor too, reporting no movement, but in a stream of jumps.
      const streaming = event.timeStamp - jumpedAt <= FINGER_WITHIN_MS;
      jump = streaming ? null : { x: event.clientX, y: event.clientY, at: event.timeStamp };
      jumpedAt = event.timeStamp;
    },
    /** True for a press or scroll that a finger made, judged by the cursor having just jumped to where it lands. */
    isFinger(event: CursorEvent): boolean {
      if (!jump) return false;
      const age = event.timeStamp - jump.at;
      return age >= 0 && age <= FINGER_WITHIN_MS && Math.hypot(event.clientX - jump.x, event.clientY - jump.y) <= FINGER_SAME_PX;
    },
  };
}
