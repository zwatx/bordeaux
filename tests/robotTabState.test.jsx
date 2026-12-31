import React from "react";
import { expect, it, vi } from "vitest";
import { createDemoProject } from "../src/core/project/defaults";
import { RobotCameras } from "../src/renderer/components/RobotCameras";
import { RobotPage } from "../src/renderer/components/RobotPage";

function find(tree, match) {
  if (Array.isArray(tree)) return tree.map(child => find(child, match)).find(Boolean);
  if (!React.isValidElement(tree)) return undefined;
  return match(tree) ? tree : find(tree.props.children, match);
}

it("clears the vertex and remounts the camera editor on a robot tab switch", () => {
  const dispatcher = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher;
  const previous = dispatcher.current, slots = [];
  let cursor = 0, effects = [];
  const slot = (initial) => {
    const index = cursor++;
    if (!(index in slots)) slots[index] = initial();
    return index;
  };
  dispatcher.current = {
    useState(initial) {
      const i = slot(() => initial);
      return [slots[i], value => { slots[i] = value; }];
    },
    useRef(initial) { return slots[slot(() => ({ current: initial }))]; },
    useMemo(build) { return slots[slot(build)]; },
    useEffect(effect, deps) {
      const i = slot(() => ({})), previous = slots[i];
      if (!previous.deps || deps.some((value, index) => !Object.is(value, previous.deps[index]))) {
        effects.push(() => { previous.cleanup?.(); slots[i] = { deps, cleanup: effect() }; });
      }
    },
  };
  try {
    const robot = { ...createDemoProject().robot, footprintPreset: { kind: "custom" },
      footprint: { kind: "polygon", verticesM: [{ x: -0.4, y: -0.4 }, { x: 0.3, y: -0.4 }, { x: 0.4, y: 0.3 }, { x: -0.4, y: 0.4 }] } };
    const render = id => {
      cursor = 0; effects = [];
      const view = RobotPage({ robot: { ...robot, id }, unitSystem: "metric", setRobot: vi.fn(),
        robots: ["a", "b"].map(robotId => ({ id: robotId, selected: robotId === id, name: robotId })) });
      effects.forEach(effect => effect());
      return view;
    };
    const vertex = (tree, index) => find(tree, el => el.key === String(index) && el.props.className?.split(" ")[0] === "rp-vertex");
    const camera = tree => find(tree, el => el.type === RobotCameras);
    const before = render("a");
    find(before, el => el.key === "2" && el.props.className === "rp-vertex").props.onClick();
    expect(vertex(render("a"), 2).props.className).toContain("selected");
    render("b");
    const after = render("b");
    expect({ selected: vertex(after, 0).props.className, cameraKeys: [camera(before).key, camera(after).key] })
      .toEqual({ selected: "rp-vertex selected", cameraKeys: ["a", "b"] });
  } finally { dispatcher.current = previous; }
});
