// A linked spot holds one robot part. Every other waypoint linked there is where the robot is when that part is on its
// point. These go through the same steps as the app (edit, sync, settle, undo, save, reopen) and check that nothing the
// user didn't touch moves, whatever they do to linked paths.
import { describe, expect, it } from 'vitest';
import { duplicatePathForLibrary, replaceEditedPath } from '../src/renderer/app/App';
import { PathLinks } from '../src/renderer/lib/pathLinks';
import { movePaths } from '../src/renderer/lib/libraryOrder';
import { lookAtPath } from '../src/renderer/lib/pathLookAt';
import { duplicateWaypoint, moveWaypointTo, removeWaypoint, reorderWaypoint, reversePath } from '../src/renderer/lib/pathEditing';
import { createUndoHistory, linkedPathIds, pathScope, undoScopes } from '../src/renderer/lib/undoHistory';
import { planPath } from '../src/core/planners/planPath';
import { pointInsideField } from '../src/core/math/fieldBounds';
import { placementErrors } from '../src/core/planners/placementIssues';
import { blankPath, buildWaypoints, createDemoProject } from '../src/core/project/defaults';
import { decodeProjectFile, encodeProjectFile } from '../src/core/project/fileFormat';
import { BLUE_ORIGIN_FIELD_REFERENCE } from '../src/core/project/fieldMigration';
import { normalizeProject } from '../src/core/project/normalize';
import { partOnField, setWaypointPart } from '../src/core/project/partPlacement';
import { flipRoutine } from '../src/renderer/lib/routineFlip';

const ARM = { id: 'arm', name: 'Arm', centerM: { x: 0.5, y: 0 } }, HOOK = { id: 'hook', name: 'Hook', centerM: { x: -0.25, y: 0.125 } };
const robotWith = (x = 0.5, y = 0) => ({ ...createDemoProject().robot, parts: [{ ...ARM, centerM: { x, y } }, HOOK] });
const path = (id, theta = 0) => ({ ...blankPath(id), id, name: id.toUpperCase(), headingMode: 'targets', waypoints: buildWaypoints([
  { x: -1.6, y: 1.4, theta: 0, stop: true }, { x: 0.5, y: 1.5, theta, thetaOn: true }, { x: 1.75, y: 1.4, theta: 0, stop: true }]) });
const project = (paths, robot = robotWith(), pathLinks = []) => ({ ...createDemoProject(), robot, paths, pathLinks,
  routines: [{ id: 'r', name: 'Go', nodes: paths.map((item) => ({ id: 'n' + item.id, type: 'path', ref: item.id })) }], activeRoutineId: 'r', editor: { activePathId: paths[0].id } });
const find = (value, id) => value.paths.find((item) => item.id === id);
const at = (value, id, index = 1) => find(value, id).waypoints[index];
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** What the app does for one edit of a path: refuse it with a reason, or write it. */
function edit(value, id, change) {
  const doc = change(structuredClone(find(value, id)));
  return PathLinks.partRefusal(value, doc) ? value : PathLinks.settle(replaceEditedPath(value, doc));
}
const choose = (value, id, index, part) => edit(value, id, (doc) => setWaypointPart(doc, index, part, value.robot));
const link = (value, id, index, toId, toIndex) => PathLinks.settle(PathLinks.linkPosition(value, id, index, toId, toIndex, 'g' + id + index + toId + toIndex));
const open = (contents) => PathLinks.settle(PathLinks.reconcile(normalizeProject(decodeProjectFile(contents).project)));
const reopen = (value) => open(encodeProjectFile(value).contents);
/** The farthest any waypoint is from where it was. */
const shift = (before, after) => Math.max(...before.paths.flatMap((doc) => doc.waypoints.map((waypoint, index) => distance(waypoint, at(after, doc.id, index)))));
const parts = (value) => value.paths.flatMap((doc) => doc.waypoints.filter((waypoint) => waypoint.place).map((waypoint) => doc.id + ':' + waypoint.place.part));
const miss = (value, id, index) => {
  const doc = find(value, id), result = planPath({ path: doc, robot: value.robot, field: value.field });
  return placementErrors(doc, value.robot, result.trajectory ?? result).find((item) => item.waypoint === index)?.missM;
};
const shared = () => choose(link(project([path('a'), path('b', 90), path('c')]), 'b', 1, 'a', 1), 'a', 1, ARM.id);

describe('one robot part per linked spot', () => {
  it('refuses a second part with a reason, and changes nothing', () => {
    const before = shared();
    const asked = setWaypointPart(structuredClone(find(before, 'b')), 1, ARM.id, before.robot);
    expect(choose(before, 'b', 1, ARM.id)).toBe(before);
    expect(PathLinks.partRefusal(before, asked)).toEqual({ label: 'One part per linked spot',
      detail: 'Waypoint 1 · A already puts Arm on its point, and Waypoint 1 · B is linked to it. Set Waypoint 1 · A to Center or unlink Waypoint 1 · B, then try again.' });
    expect(parts(choose(before, 'b', 1, HOOK.id))).toEqual(['a:arm']);
  });

  it('keeps the other waypoint’s part where it is when one goes back to Center', () => {
    const before = choose(shared(), 'b', 1, ARM.id), after = choose(before, 'b', 1, null);
    expect(at(after, 'a').place.point).toEqual(at(before, 'a').place.point);
    expect(shift(before, after)).toBeLessThan(1e-9);
  });

  it('refuses a link between two spots that each have one', () => {
    let value = project([path('a'), path('b', 90)]);
    value = choose(edit(value, 'b', (doc) => moveWaypointTo(doc, 1, { x: 1, y: 0.5 })), 'b', 1, HOOK.id);
    value = choose(value, 'a', 1, ARM.id);
    expect(link(value, 'a', 1, 'b', 1)).toBe(value);
    expect(PathLinks.linkOutcome(value, 'a', 1, 'b', 1).refusal).toBe('Waypoint 1 · A puts Arm on its point and Waypoint 1 · B puts Hook on its own. One linked spot holds one part. Set one of them to Center first, or choose another point.');
  });

  it('gives a copied path its own part without a link, where the original is', () => {
    const before = shared(), copy = duplicatePathForLibrary(find(before, 'a'), 'A copy');
    const after = PathLinks.settle({ ...before, paths: [find(before, 'a'), copy, ...before.paths.slice(1)] });
    expect(copy.waypoints[1]).toMatchObject({ place: at(before, 'a').place, x: at(before, 'a').x, y: at(before, 'a').y });
    expect(PathLinks.positionMembers(after, copy.id, 1)).toEqual([]);
    const moved = edit(after, 'a', (doc) => moveWaypointTo(doc, 1, { x: 1, y: 1 }));
    expect(distance(at(moved, copy.id), at(after, copy.id))).toBe(0);
    // A linked waypoint without the part is copied with its link, as always.
    expect(duplicatePathForLibrary(find(before, 'b'), 'B copy').waypoints[1].positionLink).toBe(at(before, 'b').positionLink);
  });

  it('keeps linked waypoints at exactly one place, so putting them in another order moves nothing', () => {
    let value = project([path('a'), path('b', 90)]);
    value.paths[0].waypoints = buildWaypoints([{ x: -1, y: 1, theta: 33 }, { x: -1.8, y: 1 }, { x: 0, y: 1.5, thetaOn: true, theta: 0 }, { x: 1.75, y: 1.4 }]);
    value = choose(link(value, 'a', 2, 'a', 0), 'a', 0, ARM.id);
    expect([at(value, 'a', 2).x, at(value, 'a', 2).y]).toEqual([at(value, 'a', 0).x, at(value, 'a', 0).y]);
    const { point } = at(value, 'a', 0).place;
    for (const change of [(doc) => { reversePath(doc); return doc; }, (doc) => reorderWaypoint(doc, 0, 2), (doc) => reorderWaypoint(doc, 2, 0)]) {
      const after = edit(value, 'a', change);
      expect(after.paths[0].waypoints.filter((waypoint) => waypoint.place).map((waypoint) => waypoint.place.point)).toEqual([point]);
    }
  });

  it('keeps one part per spot in a flipped routine', () => {
    const before = shared(), after = PathLinks.settle(flipRoutine(before, 'r', 'vertical', 'Right'));
    const copies = after.paths.filter((doc) => !find(before, doc.id));
    expect(copies.flatMap((doc) => doc.waypoints.filter((waypoint) => waypoint.place))).toHaveLength(1);
    expect(copies[0].waypoints[1].place.point).toEqual({ x: 0.5, y: -1.5 });
    expect(distance(copies[0].waypoints[1], copies[1].waypoints[1])).toBeLessThan(1e-9);
    expect(shift(before, after)).toBe(0);
  });

  it('refuses an edit that would bring a second part to a linked end, or move a part linked to one', () => {
    const ends = (value) => ({ ...value, pathLinks: [{ id: 'l', fromPathId: 'a', toPathId: 'b' }] });
    const start = PathLinks.settle(PathLinks.reconcile(ends(project([path('a'), path('b', 90)]))));
    const both = choose(choose(start, 'b', 0, ARM.id), 'a', 1, HOOK.id);
    expect(parts(both)).toEqual(['a:hook', 'b:arm']);
    for (const change of [(doc) => removeWaypoint(doc, 2), (doc) => reorderWaypoint(doc, 1, 2), (doc) => reversePath(doc) ?? doc, (doc) => duplicateWaypoint(doc, 2)]) {
      expect(edit(both, 'a', change), String(change)).toBe(both);
    }
    const asked = removeWaypoint(structuredClone(find(both, 'a')), 2);
    expect(PathLinks.partRefusal(both, asked)).toEqual({ label: 'This end is linked to a robot part',
      detail: 'End · A is linked to Start · B, which puts Arm on its point, so another waypoint can’t become the end here. Unlink End · A first, or set Start · B to Center.' });
  });

  it('refuses an undo or redo that would leave two parts on one spot', () => {
    const before = shared(), restored = structuredClone(before);
    restored.paths[1].waypoints[1].place = { part: HOOK.id, point: { x: 1, y: 1 } };
    expect(PathLinks.secondPartRefusal(before, restored)).toMatchObject({ label: 'One part per linked spot' });
    expect(PathLinks.secondPartRefusal(before, before)).toBeNull();
    // A project that already has two can still be stepped out of.
    expect(PathLinks.secondPartRefusal(restored, restored)).toBeNull();
  });

  it('opens a file with two parts on one spot by unlinking, moves nothing, and says which', () => {
    const value = shared(), point = at(value, 'a').place.point;
    // Written by a development build, which let each linked waypoint have a part on the shared point.
    const second = { ...value, paths: value.paths.map((doc) => doc.id !== 'b' ? doc : { ...doc, waypoints: doc.waypoints.map((waypoint, index) => index === 1 ? { ...waypoint, place: { part: HOOK.id, point } } : waypoint) }) };
    const contents = encodeProjectFile(second).contents, raw = normalizeProject(decodeProjectFile(contents).project);
    const { project: opened, separated } = PathLinks.separateParts(raw);
    expect(separated).toEqual(['Waypoint 1 · B']);
    const after = PathLinks.settle(PathLinks.reconcile(opened));
    expect(shift(raw, after)).toBe(0);
    expect(parts(after)).toEqual(['a:arm', 'b:hook']);
    expect(PathLinks.positionMembers(after, 'b', 1)).toEqual([]);
    expect(PathLinks.separateParts(after)).toEqual({ project: after, separated: [] });
    expect(shift(after, reopen(after))).toBe(0);
  });
});

describe('what a linked waypoint without a part does', () => {
  it('follows the robot, and takes the part’s point along when it is dragged itself', () => {
    for (const look of [false, true]) {
      let value = project([path('a', 40), path('b')]);
      if (look) value = edit(value, 'a', (doc) => { lookAtPath(doc, { x: 3, y: -2 }); return doc; });
      value = choose(link(value, 'b', 1, 'a', 1), 'a', 1, ARM.id);
      expect(distance(at(value, 'b'), at(value, 'a'))).toBeLessThan(1e-9);
      const after = edit(value, 'b', (doc) => moveWaypointTo(doc, 1, { x: 1, y: 0.25 }));
      expect(distance(at(after, 'b'), { x: 1, y: 0.25 })).toBeLessThan(1e-6);
      expect(miss(after, 'a', 1)).toBeLessThan(look ? 5e-3 : 1e-6);
    }
  });

  it('leaves the destination alone when a waypoint with a part is linked to it', () => {
    for (const mode of ['targets', 'lookAt', 'tangent']) {
      let value = project([path('a'), path('b', 90)]);
      value = edit(value, 'a', (doc) => { if (mode === 'lookAt') lookAtPath(doc, { x: 2, y: 1.5 }); else doc.headingMode = mode; return doc; });
      value = choose(edit(value, 'b', (doc) => moveWaypointTo(doc, 1, { x: 2, y: 0 })), 'a', 1, ARM.id);
      const after = link(value, 'a', 1, 'b', 1);
      expect(PathLinks.linkOutcome(value, 'a', 1, 'b', 1)).toEqual({ refusal: undefined, part: 'Arm', point: at(after, 'a').place.point });
      expect(distance(at(after, 'b'), { x: 2, y: 0 })).toBeLessThan(1e-9);
      expect(distance(at(after, 'a'), at(after, 'b'))).toBeLessThan(1e-9);
      expect(miss(after, 'a', 1)).toBeLessThan(5e-3);
    }
  });

  it('refuses a link that would put the part’s point off the field', () => {
    const value = choose(edit(project([path('a'), path('b')]), 'b', (doc) => moveWaypointTo(doc, 1, { x: 8.1, y: 1 })), 'a', 1, ARM.id);
    expect(link(value, 'a', 1, 'b', 1)).toBe(value);
    expect(PathLinks.linkOutcome(value, 'a', 1, 'b', 1).refusal).toBe('With the robot there, Arm would be off the field. Choose another point, or set Waypoint 1 · A to Center first.');
  });

  it('refuses a link that would leave a path-following part nothing to follow', () => {
    let value = edit(project([path('a'), path('b', 90)]), 'a', (doc) => ({ ...doc, headingMode: 'tangent', waypoints: doc.waypoints.map((waypoint) => ({ ...waypoint, segType: 'line' })) }));
    value = choose(link(value, 'b', 1, 'a', 2), 'a', 2, ARM.id);
    // Waypoint 1 would join the end beside it, which has the part.
    expect(link(value, 'a', 1, 'b', 1)).toBe(value);
    expect(PathLinks.linkOutcome(value, 'a', 1, 'b', 1).refusal).toBe('End · A has Arm on its point and follows its path, and this link would leave it no path to follow. Choose another point.');
  });

  it('stays put when a repeated visit to the spot is deleted', () => {
    let value = project([path('a'), path('b', 90)]);
    value.paths[0].waypoints = buildWaypoints([{ x: -1, y: 1 }, { x: -1.8, y: 1 }, { x: 0, y: 1.5, thetaOn: true, theta: 0 }, { x: 1.75, y: 1.4 }]);
    value = link(link(value, 'a', 0, 'b', 1), 'a', 2, 'b', 1);
    value = choose(choose(value, 'a', 2, ARM.id), 'b', 1, ARM.id);
    const spot = value.paths.flatMap((doc) => doc.waypoints).find((waypoint) => waypoint.place).place.point;
    const keeper = choose(choose(value, 'a', 2, null), 'b', 1, ARM.id);
    const after = edit(keeper, 'a', (doc) => removeWaypoint(doc, 2));
    expect(at(after, 'b').place.point).toEqual(at(keeper, 'b').place.point);
    expect(distance(at(after, 'b'), at(keeper, 'b'))).toBeLessThan(1e-9);
    const deleted = edit(value, 'a', (doc) => removeWaypoint(doc, 2));
    for (const waypoint of deleted.paths.flatMap((doc) => doc.waypoints)) if (waypoint.place) expect(waypoint.place.point).toEqual(spot);
  });

  it('doesn’t move when paths change order in the library', () => {
    const value = link(choose(shared(), 'b', 1, ARM.id), 'c', 1, 'a', 1);
    expect(shift(value, PathLinks.settle(movePaths(value, ['b'], null, 'a')))).toBeLessThan(1e-9);
  });
});

describe('reopening linked paths that follow their curve', () => {
  const loop = (robot) => {
    const a = path('a'), b = path('b');
    for (const doc of [a, b]) { doc.headingMode = 'tangent'; doc.waypoints = buildWaypoints([{ x: doc === a ? 0 : 2.5, y: 1.5, segType: 'line' }, { x: doc === a ? 2.5 : 0, y: 1.5 }]); }
    return link(link(project([a, b], robot), 'b', 0, 'a', 1), 'a', 0, 'b', 1);
  };
  it('moves nothing, with a part at either end or both', () => {
    for (const [x, y] of [[1, 0.45], [0.8, -0.3], [0.5, 0.2], [0.3, 0]]) {
      for (const where of [[['a', 1]], [['a', 1], ['b', 1]], [['a', 1], ['a', 0]], [['a', 0], ['b', 0]]]) {
        const value = where.reduce((next, [id, index]) => choose(next, id, index, ARM.id), loop(robotWith(x, y)));
        // Linked waypoints agree, so there is nothing for reopening to put right.
        expect(distance(at(value, 'a', 1), at(value, 'b', 0))).toBeLessThan(1e-6);
        expect(distance(at(value, 'a', 0), at(value, 'b', 1))).toBeLessThan(1e-6);
        const once = reopen(value);
        expect(shift(value, once)).toBe(0);
        expect(encodeProjectFile(once).contents).toBe(encodeProjectFile(value).contents);
      }
    }
  });
});

describe('positions that have an answer', () => {
  it('leaves a robot at the field’s edge where it is when it already faces the target', () => {
    const doc = path('a');
    doc.waypoints[2].theta = 90;
    let value = project([doc], robotWith(0.4, 0.2));
    value = choose(edit(value, 'a', (item) => moveWaypointTo(item, 2, { x: 8.059, y: 1.9 })), 'a', 2, ARM.id);
    const after = edit(value, 'a', (item) => { lookAtPath(item, { x: 8.259, y: 1.7 }); return item; });
    expect(distance(at(after, 'a', 2), at(value, 'a', 2))).toBeLessThan(1e-9);
  });

  it('finds the robot’s place at the end of a short straight stretch that follows the path', () => {
    const doc = path('a');
    doc.headingMode = 'tangent';
    doc.waypoints = buildWaypoints([{ x: 0, y: 1.5, segType: 'line' }, { x: 1, y: 1.5 }]);
    const value = choose(project([doc], robotWith(0.8, 0.4)), 'a', 1, ARM.id), end = at(value, 'a', 1);
    expect(distance(partOnField(end, Math.atan2(end.y - 1.5, end.x), { x: 0.8, y: 0.4 }), { x: 1, y: 1.5 })).toBeLessThan(1e-6);
    expect(miss(value, 'a', 1)).toBeLessThan(1e-6);
    expect(shift(value, reopen(value))).toBe(0);
  });

  it('saves a part chosen at a waypoint an older project left just outside today’s field', () => {
    const old = project([path('a')]);
    delete old.robot.parts;
    old.field = BLUE_ORIGIN_FIELD_REFERENCE;
    old.paths[0].waypoints = buildWaypoints([{ x: 2, y: 2.5, theta: -180 }, { x: 0, y: 2.5, theta: -180, thetaOn: true }, { x: 2, y: 3.5, theta: -180 }]);
    const value = open(encodeProjectFile(old).contents);
    value.robot = { ...value.robot, parts: [ARM] };
    const after = choose(value, 'a', 1, ARM.id);
    expect(at(after, 'a').place.point.x).toBeCloseTo(8.2705, 9);
    expect(shift(after, reopen(after))).toBe(0);
    // Choosing the part brought the robot's center back onto today's field, which is what planning needs.
    expect(pointInsideField(at(value, 'a'))).toBe(false);
    expect(pointInsideField(at(after, 'a'))).toBe(true);
    expect(miss(after, 'a', 1)).toBeLessThan(1e-6);
  });
});

describe('any sequence of edits', () => {
  const MODES = ['targets', 'tangent', 'lookAt', 'manual'];
  /** Seeded, so a failure names a sequence that can be run again. */
  const random = (seed) => { let state = seed; const next = () => (state = state * 48271 % 2147483647) / 2147483647; return { next, between: (a, b) => a + next() * (b - a), pick: (items) => items[Math.floor(next() * items.length)] }; };
  const spotsAgree = (value, label) => {
    for (const members of PathLinks.positionComponents(value)) {
      expect(members.filter(({ waypoint }) => waypoint.place).length, label + ' parts on one spot').toBeLessThan(2);
      for (const { waypoint } of members) expect(distance(waypoint, members[0].waypoint), label + ' linked waypoints apart').toBeLessThan(1e-6);
    }
  };
  /** Waypoints with no part, in no way linked to the edited path. An edit must leave them exactly where they are. */
  const untouched = (value, id) => { const near = new Set(linkedPathIds(value, id)); return value.paths.filter((doc) => !near.has(doc.id)); };

  it.each(Array.from({ length: 12 }, (_, index) => 771000 + index * 131))('keeps every part and every other waypoint in place, from seed %i', (seed) => {
    const { next, between, pick } = random(seed), history = createUndoHistory();
    const spot = () => ({ x: between(-7, 7), y: between(-3.2, 3.2) });
    let value = project(['a', 'b', 'c', 'd'].map((id) => path(id, between(-180, 180))), robotWith(between(0.2, 0.8), between(-0.35, 0.35)), [{ id: 'l', fromPathId: 'c', toPathId: 'd' }]);
    value = PathLinks.settle(PathLinks.reconcile(value));
    const commit = (id, change) => {
      const doc = find(value, id), edited = change(structuredClone(doc));
      if (PathLinks.partRefusal(value, edited)) return false;
      history.record({ scope: pathScope(id), touches: linkedPathIds(value, id).map(pathScope), kind: 'path', path: doc, partPoints: PathLinks.linkedPartPoints(value, id) });
      value = PathLinks.settle(replaceEditedPath(value, edited));
      return true;
    };
    const step = (direction, id) => history[direction](undoScopes('plan', id), (entry) => {
      const now = find(value, entry.path.id), inverse = { ...entry, path: now, partPoints: PathLinks.linkedPartPoints(value, now.id) };
      value = PathLinks.settle(replaceEditedPath(value, entry.path, entry.partPoints));
      return inverse;
    });
    for (let count = 0; count < 60; count += 1) {
      const id = pick(value.paths).id, doc = find(value, id), index = Math.floor(next() * doc.waypoints.length), label = `seed ${seed} step ${count}`;
      const before = value, others = untouched(value, id), kind = Math.floor(next() * 12);
      const points = value.paths.flatMap((item) => item.waypoints.flatMap((waypoint) => waypoint.place ?? [])).map((place) => place.point);
      if (kind < 2) commit(id, (item) => moveWaypointTo(item, index, spot()));
      else if (kind === 2) commit(id, (item) => { item.waypoints[index].theta = between(-180, 180); item.waypoints[index].thetaOn = next() < 0.8; return item; });
      else if (kind < 5) commit(id, (item) => setWaypointPart(item, index, pick([ARM.id, ARM.id, HOOK.id, null]), value.robot));
      else if (kind === 5 && doc.waypoints.length > 2) commit(id, (item) => removeWaypoint(item, index));
      else if (kind === 6 && doc.waypoints.length < 6) commit(id, (item) => { const copied = duplicateWaypoint(item, index); delete copied._selAfter; return copied; });
      else if (kind === 7) commit(id, (item) => next() < 0.5 ? reversePath(item) : reorderWaypoint(item, index, Math.floor(next() * doc.waypoints.length)));
      else if (kind === 8) commit(id, (item) => { const mode = pick(MODES); if (mode === 'lookAt') lookAtPath(item, spot()); else { item.headingMode = mode; for (const waypoint of item.waypoints) { delete waypoint.segmentHeadingMode; delete waypoint.segmentLookAt; } } return item; });
      else if (kind === 9) {
        const other = pick(value.paths), toIndex = Math.floor(next() * other.waypoints.length), destination = other.waypoints[toIndex], reason = PathLinks.linkOutcome(value, id, index, other.id, toIndex).refusal;
        const linked = link(value, id, index, other.id, toIndex);
        if (reason) expect(linked, label).toBe(value);
        else if (linked !== value) expect(distance(at(linked, other.id, toIndex), destination), label + ' destination').toBeLessThan(1e-6);
        // Linking is its own kind of history entry, so this sequence starts again after it.
        if (linked !== value) { value = linked; history.clear(); }
      } else if (kind === 10) {
        if (step('undo', id)) {
          const undone = value;
          if (step('redo', id)) expect(shift(before, value), label + ' undo and redo').toBeLessThan(1e-6);
          if (next() < 0.5) value = before; else { value = undone; history.clear(); }
        }
      } else if (kind === 11) value = PathLinks.settle({ ...value, robot: robotWith(between(0.2, 0.8), between(-0.35, 0.35)) });
      spotsAgree(value, label);
      // Turning, deleting, reordering and changing what the robot faces leave every part on the point it was on.
      if ([2, 5, 7, 8].includes(kind)) for (const { place } of value.paths.flatMap((item) => item.waypoints)) if (place) expect(points, label + ' part points').toContainEqual(place.point);
      if (kind !== 11 && kind !== 10) for (const doc of others.filter((item) => untouched(value, id).some((now) => now.id === item.id))) expect(find(value, doc.id), label + ' an unlinked path').toBe(doc);
      // Coincident neighbors can't be saved, with or without parts.
      let contents;
      try { contents = encodeProjectFile(value).contents; } catch { continue; }
      expect(shift(value, open(contents)), label + ' reopening').toBe(0);
    }
  });
});
