// Editing around a waypoint that puts a part of the robot on a field point: whatever moves, the part ends on a point
// the user chose, in this path and in every path linked to it.
import { describe, expect, it } from 'vitest';
import { partChoices } from '../src/renderer/components/PartOnPoint';
import { plainProblem } from '../src/renderer/components/planProblems';
import { duplicateWaypoint, moveWaypointTo, removeWaypoint, reorderWaypoint, reversePath } from '../src/renderer/lib/pathEditing';
import { PathLinks } from '../src/renderer/lib/pathLinks';
import { robotFileChanges } from '../src/renderer/lib/robotFileReview';
import { flipRoutine } from '../src/renderer/lib/routineFlip';
import { blankPath, buildWaypoints, createDemoProject } from '../src/core/project/defaults';
import { encodeProjectFile } from '../src/core/project/fileFormat';
import { robotFileContents, parseRobotFile } from '../src/core/project/robotFile';
import { countPartUses, partOnField, placeWaypoints, setWaypointPart } from '../src/core/project/partPlacement';
import { FIELD_X_MAX, FIELD_X_MIN } from '../src/core/math/fieldBounds';
import { updatePart } from '../src/core/robotParts';
import { validateProject } from '../src/core/validation';

const CLAW = { id: 'part_claw', name: 'Claw', centerM: { x: 0.45, y: 0.2 } };
const SPOT = { x: 0.1, y: 1.9 };
const robot = { ...createDemoProject().robot, parts: [CLAW] };
const path = (id = 'a') => ({ ...blankPath(id), id, headingMode: 'targets', waypoints: buildWaypoints([
  { x: -1.5, y: 1.3, theta: 0 }, { x: -0.1, y: 1.5, theta: 30, thetaOn: true }, { x: 0.7, y: 1, theta: -20, thetaOn: true }, { x: 1.5, y: 1.3, theta: 0 }]) });
const placed = (id, index = 1, point = SPOT) => setWaypointPart(path(id), index, CLAW.id, robot, point);
const project = (...paths) => ({ ...createDemoProject(), robot, paths, pathLinks: [], routines: [], activeRoutineId: undefined, editor: { activePathId: paths[0].id } });
/** How far each placed part is from its point, for headings set at their waypoint. */
const misses = (doc, on = robot) => doc.waypoints.filter((waypoint) => waypoint.place).map((waypoint) => {
  const at = partOnField(waypoint, waypoint.theta * Math.PI / 180, on.parts.find((part) => part.id === waypoint.place.part).centerM);
  return Math.hypot(at.x - waypoint.place.point.x, at.y - waypoint.place.point.y);
});
const settled = (doc) => { const next = placeWaypoints(doc, robot); for (const miss of misses(next)) expect(miss).toBeLessThan(1e-6); return next; };

describe('editing the path', () => {
  it('moves the point the user drags or types, and the robot with it', () => {
    const before = placed(), robotBefore = { ...before.waypoints[1] };
    const after = settled(moveWaypointTo(structuredClone(before), 1, { x: 0.4, y: 2.3 }));
    expect(after.waypoints[1].place.point).toEqual({ x: expect.closeTo(0.4, 9), y: expect.closeTo(2.3, 9) });
    expect(after.waypoints[1].x - robotBefore.x).toBeCloseTo(0.3, 6);
  });

  it('stays savable when a part this robot lacks is dragged to the edge of the field', () => {
    const bare = { ...robot, parts: undefined }, doc = placed();
    doc.waypoints[1].theta = 0;
    const after = moveWaypointTo(placeWaypoints(doc, robot), 1, { x: -8.25, y: 1 });
    expect(after.waypoints[1].x).toBeGreaterThanOrEqual(FIELD_X_MIN);
    expect(validateProject(encodeProjectFile({ ...project(after), robot: bare }).project).ok).toBe(true);
  });

  it('keeps every point when another waypoint is added, moved, removed or put in another order', () => {
    const edits = {
      moved: (doc) => moveWaypointTo(doc, 2, { x: 0.9, y: 0.6 }),
      removed: (doc) => removeWaypoint(doc, 2),
      duplicated: (doc) => duplicateWaypoint(doc, 2),
      reordered: (doc) => reorderWaypoint(doc, 1, 2),
      reversed: (doc) => { reversePath(doc); return doc; },
    };
    for (const edit of Object.values(edits)) {
      const after = settled(edit(structuredClone(placed())));
      expect(after.waypoints.filter((waypoint) => waypoint.place).map((waypoint) => waypoint.place.point)).toEqual([SPOT]);
    }
  });

  it('gives a duplicate its own point beside the first', () => {
    const points = settled(duplicateWaypoint(structuredClone(placed()), 1)).waypoints.filter((waypoint) => waypoint.place).map((waypoint) => waypoint.place.point);
    expect(points).toHaveLength(2);
    expect(points[0]).toEqual(SPOT);
    expect(Math.hypot(points[1].x - SPOT.x, points[1].y - SPOT.y)).toBeGreaterThan(0.1);
  });
});

describe('changing the robot', () => {
  it('moves the robot in every path that uses the part, and leaves other paths alone', () => {
    const before = project(placed('a'), path('b')), longer = updatePart(robot, CLAW.id, { centerM: { x: 0.6, y: -0.1 } });
    const after = PathLinks.settle({ ...before, robot: longer });
    expect(misses(after.paths[0], longer)[0]).toBeLessThan(1e-6);
    expect(after.paths[1]).toBe(before.paths[1]);
    expect(PathLinks.settle({ ...after, robot }).paths[0].waypoints[1].x).toBeCloseTo(before.paths[0].waypoints[1].x, 6);
    expect(countPartUses(before.paths)).toEqual({ [CLAW.id]: 1 });
  });

  it('carries parts in the robot file and lists each difference before a pull replaces them', () => {
    expect(parseRobotFile(robotFileContents('Comp', robot)).robot.parts).toEqual([CLAW]);
    const rows = robotFileChanges(robot, { ...robot, parts: [{ ...CLAW, name: 'Arm', centerM: { x: 0.5, y: 0.2 } }, { id: 'part_hook', name: 'Hook', centerM: { x: 0, y: 0 } }] });
    expect(rows.map((group) => group.section)).toEqual(['Parts']);
    expect(rows[0].rows.map((row) => row.label)).toEqual(['Claw name', 'Claw forward', 'Hook', 'Hook forward', 'Hook left']);
  });
});

describe('linked waypoints', () => {
  // What the app does when a path is edited, or put back by Undo with the points it kept.
  const replaceEditedPath = (value, doc, points) => PathLinks.sync({ ...value, paths: value.paths.map((item) => item.id === doc.id ? doc : item) }, doc.id, value.paths.find((item) => item.id === doc.id), points);
  const link = (doc, index) => ({ ...doc, waypoints: doc.waypoints.map((waypoint, at) => at === index ? { ...waypoint, positionLink: 'station' } : waypoint) });

  it('keeps an ordinary linked waypoint where the robot is, and follows it when the point moves', () => {
    const start = PathLinks.settle(project(link(placed('a'), 1), link(path('b'), 2)));
    expect(start.paths[1].waypoints[2]).toMatchObject({ x: start.paths[0].waypoints[1].x, y: start.paths[0].waypoints[1].y });
    const moved = { ...start, paths: [moveWaypointTo(structuredClone(start.paths[0]), 1, { x: 0.4, y: 2.2 }), start.paths[1]] };
    const after = PathLinks.settle(PathLinks.sync(moved, 'a', start.paths[0]));
    expect(misses(after.paths[0])[0]).toBeLessThan(1e-6);
    expect(after.paths[1].waypoints[2].x).toBeCloseTo(after.paths[0].waypoints[1].x, 6);
    expect(PathLinks.settle(after)).toBe(after);
  });

  it('shares one point between two linked parts that arrive at different headings', () => {
    const second = { ...path('b') };
    second.waypoints = second.waypoints.map((waypoint, index) => index === 2 ? { ...waypoint, theta: 140 } : waypoint);
    const both = project(link(placed('a'), 1), link(setWaypointPart(second, 2, CLAW.id, robot, SPOT), 2));
    const after = PathLinks.settle(PathLinks.reconcile(both));
    expect(after.paths.flatMap((doc) => misses(doc)).every((miss) => miss < 1e-6)).toBe(true);
    expect(after.paths[1].waypoints[2].place.point).toEqual(after.paths[0].waypoints[1].place.point);
    expect(after.paths[1].waypoints[2].x).not.toBeCloseTo(after.paths[0].waypoints[1].x, 1);
    expect(PathLinks.linkedPartPoint(after, 'b', 2)).toEqual(SPOT);
  });

  it('stops a drag where the linked part would leave the field, so the project still saves', () => {
    const start = PathLinks.settle(project(link(placed('a'), 1), link(path('b'), 2)));
    start.paths[0].waypoints[1].theta = 0;
    const settledStart = PathLinks.settle(start), dragged = moveWaypointTo(structuredClone(settledStart.paths[1]), 2, { x: 8.2, y: 1 });
    const after = PathLinks.settle(PathLinks.sync({ ...settledStart, paths: [settledStart.paths[0], dragged] }, 'b', settledStart.paths[1]));
    expect(after.paths[0].waypoints[1].place.point.x).toBe(FIELD_X_MAX);
    expect(misses(after.paths[0])[0]).toBeLessThan(1e-6);
    expect(validateProject(encodeProjectFile(after).project).ok).toBe(true);
  });

  it('undoes an edit made before the robot changed without moving the linked point', () => {
    const start = PathLinks.settle(project(link(placed('a'), 1), link(path('b'), 2)));
    const points = PathLinks.linkedPartPoints(start, 'b');
    expect(points).toEqual([[2, SPOT]]);
    const turned = { ...start.paths[1], waypoints: start.paths[1].waypoints.map((waypoint, index) => index === 1 ? { ...waypoint, theta: 70 } : waypoint) };
    const longer = PathLinks.settle({ ...start, paths: [start.paths[0], turned], robot: updatePart(robot, CLAW.id, { centerM: { x: 0.8, y: 0.2 } }) });
    const undone = PathLinks.settle(replaceEditedPath(longer, start.paths[1], points));
    expect(undone.paths[1].waypoints[1].theta).toBe(30);
    expect(undone.paths[0].waypoints[1].place.point).toEqual(SPOT);
    expect(undone.paths[1].waypoints[2].x).toBeCloseTo(undone.paths[0].waypoints[1].x, 6);
    expect(undone.paths[0].waypoints[1].x).toBeCloseTo(longer.paths[0].waypoints[1].x, 6);

    // Undoing a move of the point itself still brings the point back.
    const moved = PathLinks.settle(replaceEditedPath(longer, moveWaypointTo(structuredClone(longer.paths[1]), 2, { x: 1, y: 2 })));
    expect(moved.paths[0].waypoints[1].place.point).not.toEqual(SPOT);
    expect(PathLinks.settle(replaceEditedPath(moved, longer.paths[1], points)).paths[0].waypoints[1].place.point).toEqual(SPOT);
  });

  it('undoes a move of a point two parts share, even where the robot ends up in the same place', () => {
    const claw = (x) => ({ ...robot, parts: [{ ...CLAW, centerM: { x, y: 0 } }] }), point = { x: 1.5, y: 1.3 };
    const end = (id) => { const doc = path(id); Object.assign(doc.waypoints[3], { place: { part: CLAW.id, point } }); return link(doc, 3); };
    const start = PathLinks.settle({ ...project(end('a'), end('b')), robot: claw(0.5) });
    const moved = PathLinks.settle(replaceEditedPath(start, moveWaypointTo(structuredClone(start.paths[1]), 3, { x: 1.75, y: 1.3 })));
    expect(moved.paths[0].waypoints[3].place.point).toEqual({ x: 1.75, y: 1.3 });
    const longer = PathLinks.settle({ ...moved, robot: claw(0.75) });
    expect(longer.paths[1].waypoints[3].x).toBeCloseTo(start.paths[1].waypoints[3].x, 9);
    const undone = PathLinks.settle(replaceEditedPath(longer, start.paths[1], PathLinks.linkedPartPoints(start, 'b')));
    expect(undone.paths.map((doc) => doc.waypoints[3].place.point)).toEqual([point, point]);
    expect(undone.paths.map((doc) => doc.waypoints[3].x)).toEqual([expect.closeTo(0.75, 9), expect.closeTo(0.75, 9)]);
  });

  it('does nothing at all without a placed part', () => {
    const plain = project(link(path('a'), 1), path('b'));
    expect(PathLinks.settle(plain)).toBe(plain);
  });
});

describe('a flipped routine', () => {
  it('puts the part on the mirrored point in the copied path', () => {
    const value = { ...project(placed('a')), routines: [{ id: 'r', name: 'Left', nodes: [{ id: 'n', type: 'path', ref: 'a' }] }], activeRoutineId: 'r' };
    const copy = flipRoutine(value, 'r', 'vertical', 'Right').paths.find((doc) => doc.id !== 'a');
    expect(copy.waypoints[1].place.point).toEqual({ x: SPOT.x, y: -SPOT.y });
    expect(misses(copy)[0]).toBeLessThan(1e-6);
  });
});

describe('what the editor says', () => {
  it('offers nothing until the robot has a part, and names a part this robot lacks', () => {
    const waypoint = placed().waypoints[1], bare = { ...robot, parts: undefined, planning: undefined };
    expect(partChoices(path().waypoints[1], bare)).toBeNull();
    expect(partChoices(waypoint, robot)).toEqual({ missing: false, items: [{ value: '', label: 'Center' }, { value: CLAW.id, label: 'Claw' }] });
    expect(partChoices(waypoint, bare)).toMatchObject({ missing: true, items: [{ label: 'Center' }, { value: CLAW.id, label: 'Missing part' }] });
  });

  it('says which part misses, by how much, where, and what to do', () => {
    const at = { code: 'robot-part', severity: 'error', f0: 0.5, f1: 0.5, waypoint: 1, segment: 1 };
    expect(plainProblem({ ...at, part: 'Claw', measured: 0.12, unit: 'm' }, 3)).toMatchObject({ text: 'Claw misses its point', where: 'Waypoint 1', values: 'Off by 0.12\u00a0m', advice: 'Move the point, or change the heading there.' });
    expect(plainProblem(at, 3)).toMatchObject({ text: 'This robot doesn’t have that part', where: 'Waypoint 1', values: null });
  });
});
