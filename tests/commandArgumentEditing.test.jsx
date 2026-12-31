import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { createDemoProject } from "../src/core/project/defaults";
import { ContextInspector, CommandLoopEditor, CommandParameterEditor } from "../src/renderer/components/ContextInspector";
import { PathPanel } from "../src/renderer/components/PathPanel";
import { StepInspector } from "../src/renderer/components/RoutineInspector";

const speed = { role: "argument", name: "speed", schema: { kind: "number", valueType: "DBL" } };
const turn = { ...speed, name: "turn", max: 100, defaultValue: 0 };
const command = { id: "drive", label: "Drive", member: "Drive", parameters: [speed, turn],
  labviewConnector: { inputs: [], defaults: { turn: 0 } } };
const catalog = { commands: [command] };
const invoke = (args = { speed: 2, turn: 119, prior: 22 }) => ({ commandId: command.id, arguments: args });

function find(tree, matches) {
  if (Array.isArray(tree)) return tree.map(child => find(child, matches)).find(Boolean);
  if (!React.isValidElement(tree)) return undefined;
  return matches(tree) ? tree : find(tree.props.children, matches);
}

function step(kind, invocation, inspect) {
  const set = vi.fn();
  const node = kind === "ordinary" ? { id: "step", type: "function", cat: "command", invocation }
    : { id: "step", type: "driveCommand", invocation, timeoutS: 1 };
  renderToStaticMarkup(React.createElement(function Probe() {
    let tree = StepInspector({ node, paths: [], acq: { set }, robotProject: { catalog } });
    const motion = find(tree, el => el.type.name === "MotionInspector");
    if (motion) tree = motion.type(motion.props);
    inspect(tree);
    return null;
  }));
  return set;
}

function event(invocation, grouped, inspect) {
  const set = vi.fn(), project = createDemoProject(), doc = project.paths[0];
  doc.markers = [{ id: "event", name: "Event", f: 0, ...(grouped
    ? { commandGroup: { mode: "sequential", commands: [invocation, invoke({ speed: 1 })] } }
    : { invocation }) }];
  renderToStaticMarkup(React.createElement(function Probe() {
    const tree = ContextInspector({ doc, project, robot: project.robot, derived: { sample: { length: 1 } },
      sel: { kind: "em", idx: 0, member: 0 }, robotProject: { catalog }, actions: { setMarker: set } });
    const marker = find(tree, el => el.type.name === "MarkerCommands");
    const editor = find(marker.type(marker.props), el => el.type.name === "MarkerCommandEditor");
    inspect(editor.type(editor.props));
    return null;
  }));
  return () => {
    const patch = set.mock.lastCall?.[1];
    return grouped ? patch?.commandGroup.commands[0] : patch?.invocation;
  };
}

const editSpeed = tree => find(tree, el => el.type === CommandParameterEditor && el.props.parameter.name === "speed").props.onChange(3);
const repair = tree => {
  const routine = find(tree, el => el.type.name === "ArgumentsMismatch");
  if (routine) routine.props.onRepair();
  else find(tree, el => el.type === "button" && el.props.children === "Use current defaults").props.onClick();
};

it.each(["ordinary", "motion"])("editing a %s command step keeps unrelated saved arguments and leaves repair explicit", kind => {
  const set = step(kind, invoke(), editSpeed);
  expect(set.mock.lastCall[1].invocation.arguments).toEqual({ speed: 3, turn: 119, prior: 22 });
  expect(step(kind, invoke(), repair).mock.lastCall[1].invocation.arguments).toEqual({ speed: 2, turn: 0 });
});

it.each([false, true])("editing a path command preserves unrelated saved arguments (grouped=%s)", grouped => {
  expect(event(invoke(), grouped, editSpeed)().arguments).toEqual({ speed: 3, turn: 119, prior: 22 });
  expect(event(invoke(), grouped, repair)().arguments).toEqual({ speed: 2, turn: 0 });
  expect(event(invoke(), grouped, tree => {
    find(tree, el => el.type === "input" && el.props.type === "checkbox").props.onChange({ target: { checked: true } });
  })()).toMatchObject({ arguments: invoke().arguments, cancelOnPathEnd: true });
  expect(event(invoke(), grouped, tree => {
    find(tree, el => el.type === CommandLoopEditor).props.onChange({ until: { kind: "time", seconds: 2 } });
  })()).toMatchObject({ arguments: invoke().arguments, loop: { until: { kind: "time", seconds: 2 } } });
});

it("does not warn when the event omits a parameter with a VI default", () => {
  event(invoke({ speed: 2 }), false, tree => {
    expect(find(tree, el => el.props.className === "cmd-schema-warning")).toBeUndefined();
  });
});

it("uses only own argument properties for routine repair", () => {
  const saved = Object.assign(Object.create({ turn: 70 }), { speed: 2, prior: 22 });
  expect(step("motion", invoke(saved), repair).mock.lastCall[1].invocation.arguments).toEqual({ speed: 2, turn: 0 });
});

it("still warns when a nested SGL value overflows its wire type", () => {
  const previous = speed.schema;
  speed.schema = { kind: "array", element: { kind: "number", valueType: "SGL" } };
  try {
    step("ordinary", invoke({ speed: [1e50] }), tree => {
      expect(find(tree, el => el.type.name === "ArgumentsMismatch")).toBeDefined();
    });
  } finally { speed.schema = previous; }
});

it.each([false, true])("reselecting the same path command keeps saved arguments (grouped=%s)", grouped => {
  const patch = event(invoke(), grouped, tree => {
    find(tree, el => el.props.id?.endsWith("-command")).props.onChange(command.id);
  });
  expect(patch()).toBeUndefined();
});

it("reselecting the same command on the path panel keeps saved arguments", () => {
  const project = createDemoProject(), doc = project.paths[0], setMarker = vi.fn();
  doc.markers = [{ id: "event", f: 0, invocation: invoke() }];
  renderToStaticMarkup(React.createElement(function Probe() {
    const tree = PathPanel({ doc, project, robot: project.robot, derived: { sample: { length: 1 } },
      tl: { empty: true }, sel: { kind: "em", idx: 0 }, robotProject: { catalog }, actions: { setMarker } });
    find(tree, el => el.props.id === "band-command").props.onChange(command.id);
    return null;
  }));
  expect(setMarker).not.toHaveBeenCalled();
});
