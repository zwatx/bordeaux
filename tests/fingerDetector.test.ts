import { describe, expect, it } from "vitest";
import { createFingerDetector } from "../src/renderer/lib/fingerDetector";

// Event shapes recorded from a touchscreen MacBook Pro (macOS 27): the cursor jumps to the finger with no movement,
// then a scroll or press arrives there; a trackpad reaches the same point through small moves.
const move = (clientX: number, clientY: number, movementX: number, movementY: number, timeStamp: number) => ({ clientX, clientY, movementX, movementY, timeStamp });

describe("finger detector", () => {
  it("recognises a scroll that follows the cursor jumping to a finger", () => {
    const fingers = createFingerDetector();
    fingers.move(move(835, 699, 4, -2, 1000));
    fingers.move(move(333, 352, 0, 0, 1100));
    expect(fingers.isFinger({ clientX: 333, clientY: 352, timeStamp: 1112 })).toBe(true);
  });

  it("recognises a tap or long press whose pointer coordinates are fractional", () => {
    const fingers = createFingerDetector();
    fingers.move(move(693, 347, 1, 0, 1000));
    fingers.move(move(316, 343, 0, 0, 1200));
    expect(fingers.isFinger({ clientX: 316.5, clientY: 343.5, timeStamp: 1201 })).toBe(true);
  });

  it("leaves a trackpad scroll alone when the cursor got there by moving", () => {
    const fingers = createFingerDetector();
    for (let i = 0; i <= 20; i++) fingers.move(move(334 - i * 0.4, 379 - i, i % 2 ? 0 : -1, -1, 1000 + i * 8));
    fingers.move(move(326, 357, 0, -2, 1170));
    expect(fingers.isFinger({ clientX: 326, clientY: 357, timeStamp: 1180 })).toBe(false);
  });

  it("ignores the cursor resting still, a jump elsewhere and a stale jump", () => {
    const fingers = createFingerDetector();
    fingers.move(move(400, 300, 3, 3, 1000));
    fingers.move(move(400, 300, 0, 0, 1010));
    expect(fingers.isFinger({ clientX: 400, clientY: 300, timeStamp: 1020 })).toBe(false);
    fingers.move(move(200, 200, 0, 0, 2000));
    expect(fingers.isFinger({ clientX: 260, clientY: 200, timeStamp: 2010 })).toBe(false);
    expect(fingers.isFinger({ clientX: 200, clientY: 200, timeStamp: 2150 })).toBe(false);
  });

  it("does not treat the Mac putting the cursor back after a touch as a finger", () => {
    const fingers = createFingerDetector();
    fingers.move(move(316, 343, 0, 0, 1000));
    fingers.move(move(693, 347, 377, 4, 1002));
    expect(fingers.isFinger({ clientX: 693, clientY: 347, timeStamp: 1010 })).toBe(false);
  });

  it("leaves a scroll alone once the mouse or trackpad has moved, even a pixel, after a jump", () => {
    // The first move after the cursor enters the window also reports no movement.
    const fingers = createFingerDetector();
    fingers.move(move(400, 300, 0, 0, 1000));
    fingers.move(move(401, 300, 1, 0, 1008)); // Within the finger tolerance, so only the movement tells them apart.
    expect(fingers.isFinger({ clientX: 401, clientY: 300, timeStamp: 1016 })).toBe(false);
  });

  it("does not treat a remote desktop's stream of jumps as a finger", () => {
    const fingers = createFingerDetector();
    for (let i = 0; i <= 10; i++) fingers.move(move(200 + i * 12, 300, 0, 0, 1000 + i * 16));
    expect(fingers.isFinger({ clientX: 320, clientY: 300, timeStamp: 1170 })).toBe(false);
  });

  it("recognises a second finger that lands soon after the first lifts", () => {
    const fingers = createFingerDetector();
    fingers.move(move(316, 343, 0, 0, 1000));
    fingers.move(move(693, 347, 377, 4, 1080));
    fingers.move(move(420, 200, 0, 0, 1160));
    expect(fingers.isFinger({ clientX: 420, clientY: 200, timeStamp: 1170 })).toBe(true);
  });

  it("starts one gesture per landing", () => {
    const fingers = createFingerDetector();
    fingers.move(move(333, 352, 0, 0, 1000));
    fingers.claim();
    expect(fingers.isFinger({ clientX: 333, clientY: 352, timeStamp: 1160 })).toBe(false);
    fingers.move(move(693, 347, 360, -5, 1200));
    fingers.move(move(333, 352, 0, 0, 1240));
    expect(fingers.isFinger({ clientX: 333, clientY: 352, timeStamp: 1250 })).toBe(true);
  });
});
