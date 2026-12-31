import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildWaypoints, createDemoProject } from "../src/core/project/defaults";
import { getPlanner } from "../src/core/planners";
import type { RoutineNode } from "../src/core/types";
// @ts-expect-error Intentional renderer JS API.
import { AUTO } from "../src/renderer/lib/routineModel";
// @ts-expect-error The routine inspector is a JavaScript component.
import { StepInspector } from "../src/renderer/components/RoutineInspector";

const catalog = { authoritative: true, generatedSchemaVersion: "1.2", conditions: [], builtIns: [], warnings: [], commands: [{ id: "Shoot", label: "Shoot", member: "Shoot", labviewConnector: {},
  parameters: [{ name: "rpm", label: "RPM", role: "argument", valueType: "DBL", defaultValue: 3000, schema: { kind: "number", valueType: "DBL" } }] }] };
const shoot = (args: Record<string, unknown>, extra = {}) => ({ id: "shoot", type: "function", cat: "command", title: "Shoot", invocation: { commandId: "Shoot", arguments: args }, ...extra });
const wait = (id: string) => ({ id, type: "builtin", builtinId: "bordeaux.wait", arguments: { durationS: 1 } } as unknown as RoutineNode);
const inspect = (node: ReturnType<typeof shoot>) => {
  const routine = { id: "r", name: "Auto", nodes: [node] };
  const issues = AUTO.analyze(routine, [], catalog);
  return { issues, markup: renderToStaticMarkup(createElement(StepInspector, { node, routine, routines: [routine], paths: [], issues, acq: {}, run: { segs: [] }, robotProject: { catalog } })) };
};

describe("saved command arguments", () => {
  it.each([{}, { rpm: "fast" }, { rpm: 3000, removed: 1 }])("reports %j once, with a way to repair it", (args) => {
    const { issues, markup } = inspect(shoot(args));
    expect(issues).toMatchObject([{ code: "command-arguments", severity: "error" }]);
    expect(markup.match(/Saved arguments no longer match this command/g)).toHaveLength(1);
    expect(markup).toContain("Use current defaults");
  });
  it("says nothing about arguments that match", () => {
    const { issues, markup } = inspect(shoot({ rpm: 4000 }));
    expect(issues).toEqual([]);
    expect(markup).not.toContain("Use current defaults");
  });
});

it("says a command's time limit can't be exported yet", () => {
  const boundary = "Robot runtime support is required before export.";
  expect(inspect(shoot({ rpm: 4000 }, { ends: { timeoutS: 2, onTimeout: "continue" } })).markup).toContain(boundary);
  expect(inspect(shoot({ rpm: 4000 })).markup).not.toContain(boundary);
});

describe("the robot before the first path", () => {
  const { robot, paths: [path] } = createDemoProject();
  path.waypoints = buildWaypoints([{ x: 1, y: 2, theta: 90 }, { x: 6, y: 2, theta: 90 }]);
  path.ranges = []; path.targets = []; path.markers = [];
  const trajectory = getPlanner("profiledSpline").generate({ robot, path });
  const run = (nodes: unknown[]) => AUTO.buildRun({ id: "auto", name: "Auto", nodes }, [path], robot, {}, "profiledSpline", undefined, { [path.id]: { finalTrajectory: trajectory } });
  const drive = { id: "drive", type: "path", ref: path.id };
  it("waits at the start of that path", () => {
    const preview = run([wait("first"), wait("second"), drive]);
    const start = AUTO.poseAt(preview, 2.0001, robot);
    expect(start.x).toBeCloseTo(1, 2);
    for (const time of [0, 1.5]) {
      const pose = AUTO.poseAt(preview, time, robot);
      expect(pose).toMatchObject({ speed: 0 });
      expect(pose.x).toBeCloseTo(1, 6); expect(pose.y).toBeCloseTo(2, 6); expect(pose.heading).toBeCloseTo(start.heading, 2);
    }
  });
  it("has no pose when no path is previewed", () => {
    expect(AUTO.poseAt(run([wait("only")]), 0.5, robot)).toBeNull();
  });
});
