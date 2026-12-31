import { describe, expect, it } from "vitest";
import { buildRobotBinary } from "../src/core/export/robotBinary";
import { buildRoutineRuntime } from "../src/core/export/routineRuntime";
import { buildRobotTrajectory } from "../src/core/export/robotTrajectory";
import { decodeProjectFile, encodeProjectFile } from "../src/core/project/fileFormat";
import { projectDocuments } from "../src/core/project/folderLayout";
import { DEFAULT_START_POSE_CHECK, parallelDriveConflict, pathsAfterRuntimeMotion } from "../src/core/routineMotion";
import type { AutonomousRoutine, RoutineGroupNode, RoutineNode } from "../src/core/types";
// @ts-expect-error Renderer model is JavaScript.
import { AUTO } from "../src/renderer/lib/routineModel";
// @ts-expect-error Renderer component is JavaScript.
import { referencingRoutines } from "../src/renderer/components/EditorLibrary";
import { routineRuntimeFixture } from "./fixtures/routineRuntimeFixture";

const drive = { id: "drive", type: "driveCommand", timeoutS: 2 } as const;
const routine = (nodes: RoutineNode[]): AutonomousRoutine => ({ id: "routine", name: "Motion", nodes });

describe("runtime motion authoring", () => {
  it("round-trips command arguments, fallback, and pose checks in a project with a named robot", () => {
    const { project, invocation } = routineRuntimeFixture();
    project.robots = [{ id: "practice", name: "Practice robot" }];
    project.activeRobotId = "practice";
    const ref = project.paths[0].id;
    const fallback = { id: "fallback", type: "path", ref, startPoseCheck: DEFAULT_START_POSE_CHECK } as const;
    const nodes: RoutineNode[] = [{ ...drive, invocation: invocation() }, {
      id: "generate", type: "generateAndFollow", invocation: { ...invocation(), arguments: { Enabled: false, Sequence: "9223372036854775807" } },
      timeoutS: 0.35, pathResult: "Pickup approach", fallback,
    }, { ...fallback, id: "return" }];
    project.routines = [routine(nodes), { id: "ordinary", name: "Ordinary", nodes: [] }];
    const { contents } = encodeProjectFile(project);
    const reopened = decodeProjectFile(contents).project;
    expect(reopened.schemaVersion).toBe("1.4");
    expect(reopened.activeRobotId).toBe("practice");
    expect(reopened.routines[0].nodes).toEqual(nodes);
    const documents = projectDocuments(reopened).filter(doc => doc.file.endsWith(".routine")).map(doc => JSON.parse(doc.contents));
    expect(documents[0]).toMatchObject({ format: "bordeaux-routine/2", nodes });
    expect(documents[1].format).toBe("bordeaux-routine/1");
    reopened.routines[0].nodes.pop();
    expect(referencingRoutines(reopened.routines, ref)).toEqual([reopened.routines[0]]);
  });

  it("requires capabilities for BDR motion, refuses it in the legacy exporter, and still exports a path", () => {
    const { project, binary, bindings } = routineRuntimeFixture();
    const ref = project.paths[0].id;
    project.routines = [routine([drive])];
    expect(() => buildRoutineRuntime(project, "routine", bindings)).toThrow(/Place Bordeaux Routine Capabilities\.json beside the linked LabVIEW project/);
    expect(() => buildRobotTrajectory(project, binary.catalog)).toThrow(/Save it as a draft/);
    expect(() => buildRobotBinary(project, { kind: "path", id: ref }, binary)).not.toThrow();
    project.routines[0].nodes = [{ id: "path", type: "path", ref, startPoseCheck: DEFAULT_START_POSE_CHECK }];
    expect(() => buildRoutineRuntime(project, "routine", bindings)).toThrow(/Place Bordeaux Routine Capabilities\.json beside the linked LabVIEW project/);
    expect(() => buildRobotTrajectory(project, binary.catalog)).toThrow(/start-pose check/);
  });

  it("allows local drafts but rejects a generated fallback without a start-pose check", () => {
    const { project } = routineRuntimeFixture();
    const generate = { id: "generate", type: "generateAndFollow", timeoutS: 0.25, pathResult: "Trajectory" } as const;
    project.routines = [routine([drive, generate])];
    expect(encodeProjectFile(project).project.routines[0].nodes).toEqual([drive, generate]);
    const invalid = structuredClone(project);
    Object.assign(invalid.routines[0].nodes[1], { fallback: { id: "fallback", type: "path", ref: project.paths[0].id } });
    expect(() => encodeProjectFile(invalid)).toThrow(/fallback must be a path with a start-pose check/);
  });

  it("requires the pose check on every reachable route and across repeat passes", () => {
    const path = (id: string) => ({ id, type: "path" as const, ref: "p" });
    const source = routine([{ id: "loop", type: "repeat", times: 2, nodes: [path("entry"), {
      id: "choice", type: "decision", cond: "sees-piece", thenLabel: "Yes", elseLabel: "No", then: [drive], else: [],
    }] }, path("return"), path("after-return")]);
    expect([...pathsAfterRuntimeMotion(source)]).toEqual(["entry", "return"]);
  });

  it("checks every command inside the same sequential branch of a parallel group", () => {
    const { invocation } = routineRuntimeFixture();
    const driving = { ...drive, invocation: invocation() };
    const intake = { id: "intake", type: "function", cat: "command", invocation: invocation() } as const;
    const sequence: RoutineGroupNode = { id: "sequence", type: "group", mode: "sequential", nodes: [driving, intake] };
    const group: RoutineGroupNode = { id: "parallel", type: "group", mode: "parallel", nodes: [sequence] };
    expect(parallelDriveConflict(group)).toBe("undeclared");
    expect(AUTO.analyze(routine([group])).filter(({ code }: { code: string }) => code === "parallel-drive"))
      .toEqual([expect.objectContaining({ nodeId: "parallel", message: expect.stringContaining("must explicitly declare") })]);

    const declared = { ...group, nodes: [{ ...sequence, nodes: [driving, { ...intake, driveUsage: "none" as const }] }] };
    expect(parallelDriveConflict(declared)).toBeNull();
    const second = { ...driving, id: "second-owner" };
    expect(AUTO.editRoutine(routine([declared]), {
      kind: "insert", listRef: { kind: "group", nodeId: "sequence" }, index: 1, node: second,
    })).toMatchObject({ changed: false, reason: "A parallel group may contain at most one drive command, including inside sequential groups." });

    const olderDraft = routine([{ ...group, nodes: [{ ...sequence, nodes: [driving, second] }] }]);
    expect(AUTO.analyze(olderDraft)).toContainEqual(expect.objectContaining({ nodeId: "parallel", code: "parallel-drive" }));
    const unrelated = AUTO.editRoutine(olderDraft, {
      kind: "insert", listRef: { kind: "root" }, index: 1, node: { id: "next", type: "builtin", builtinId: "bordeaux.wait", arguments: { durationS: 1 } },
    });
    expect(unrelated.changed).toBe(true);
    expect(AUTO.editRoutine(olderDraft, {
      kind: "insert", listRef: { kind: "group", nodeId: "sequence" }, index: 2, node: { ...driving, id: "third-owner" },
    }).changed).toBe(false);
    const repaired = AUTO.editRoutine(olderDraft, {
      kind: "move", nodeId: second.id, listRef: { kind: "root" }, index: 1,
    });
    expect(repaired.changed).toBe(true);
    expect(AUTO.analyze(repaired.routine)).not.toContainEqual(expect.objectContaining({ code: "parallel-drive" }));
  });

  it("stops the trace before motion and only draws a later path as a selected reference", () => {
    const { project } = routineRuntimeFixture();
    const ref = project.paths[0].id;
    const source = routine([{ id: "before", type: "path", ref }, drive, { id: "after", type: "path", ref }]);
    const run = AUTO.buildRun(source, project.paths, project.robot, {}, project.plannerId, null);
    expect(run.runtimeBoundary).toBe("Drive with command");
    expect(run.steps.map((step: { nodeId: string }) => step.nodeId)).toEqual(["before", "drive"]);
    expect(run.total).toBeGreaterThan(0);
    expect(AUTO.poseAt(run, run.total, project.robot)).toBeNull();
    expect(AUTO.fieldOverlay(run, { time: run.total, running: true, playing: true, selectedId: "after" }).map((seg: { nodeId: string }) => seg.nodeId)).toEqual(["before"]);
    expect(AUTO.fieldOverlay(run, { time: run.total, running: true, playing: false, selectedId: "after" })).toMatchObject([{ nodeId: "after", step: 3, state: "focus" }]);
  });

  it("shows the path's initial pose during an opening wait, and hides it during opening runtime motion", () => {
    const { project } = routineRuntimeFixture(), path = project.paths[0];
    const follow = { id: "follow", type: "path", ref: path.id } as const;
    const wait = { id: "wait", type: "builtin", builtinId: "bordeaux.wait", arguments: { durationS: 1 } } as const;
    const run = (nodes: RoutineNode[]) => AUTO.buildRun(routine(nodes), project.paths, project.robot, {}, project.plannerId, null);
    const atStart = AUTO.poseAt(run([follow]), 0);
    expect(atStart).toMatchObject({ x: path.waypoints[0].x, y: path.waypoints[0].y });
    expect(AUTO.poseAt(run([wait, follow]), 0)).toEqual({ x: atStart.x, y: atStart.y, heading: atStart.heading, speed: 0 });
    expect(AUTO.poseAt(run([drive, follow]), 0)).toBeNull();
  });

  it("closes the preview span when runtime motion starts inside a sequential group", () => {
    const { project } = routineRuntimeFixture();
    const source = routine([{ id: "group", type: "group", mode: "sequential", nodes: [
      { id: "wait", type: "builtin", builtinId: "bordeaux.wait", arguments: { durationS: 1 } }, drive,
    ] }]);
    const run = AUTO.buildRun(source, project.paths, project.robot, {}, project.plannerId, null);
    expect(run.runtimeBoundary).toBe("Drive with command");
    expect(run.trace.map((entry: { kind: string }) => entry.kind)).toEqual(["groupStart", "wait", "runtime", "groupEnd"]);
    expect(run.groupSpans).toMatchObject([{ nodeId: "group", t0: 0, t1: 1 }]);
  });
});
