import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { optimizeRouteFinal } from '../src/core/planners/routeFinal';
import { applyRoute } from '../src/core/planners/routeGeometry';
import { planPath } from '../src/core/planners/planPath';
import { blankPath, buildWaypoints, createDemoProject } from '../src/core/project/defaults';
import { FieldStatus, isConfirmation } from '../src/renderer/components/FieldStatus';
import { OptimizationPanel } from '../src/renderer/components/OptimizationPanel';
import { ProjectChip } from '../src/renderer/components/ProjectChip';
import { RoutinePanel } from '../src/renderer/components/RoutinePanel';
import { createLibraryDurations } from '../src/renderer/lib/libraryDurations';
import { lookAtPath, pathLookAt } from '../src/renderer/lib/pathLookAt';
import { collisionFact, collisionsOf, pathExportNotice, routineCollisionIssues } from '../src/renderer/lib/pathExportText';
import { AUTO } from '../src/renderer/lib/routineModel';
import { routineSummary } from '../src/renderer/lib/routineSummary';
import { createUndoHistory, pathScope, undoScopes } from '../src/renderer/lib/undoHistory';

const project = createDemoProject();
const robot = { ...project.robot, w: 0.6, l: 0.6, heightM: 0.5 };
const path = (id, points) => ({ ...blankPath(id), id, headingMode: 'manual', waypoints: buildWaypoints(points).map((point) => ({ ...point, theta: 0, thetaOn: true })) });
const through = path('Through', [{ x: 1.5, y: 0.1 }, { x: 5.5, y: 0.1 }]);
const clear = path('Clear', [{ x: 1.2, y: 1.5 }, { x: -1.2, y: 1.5 }]);
const plan = (doc) => planPath({ path: doc, robot, field: project.field });
const hubHit = { code: 'field-collision', severity: 'warning', f0: 0.3, f1: 0.7, obstacle: 'blue HUB', message: 'Robot hits the blue HUB' };
const wallHit = { ...hubHit, obstacle: 'field wall', message: 'Robot hits the field wall' };
const tooTall = { ...hubHit, obstacle: 'blue TRENCH', tooTall: true, message: 'Robot doesn’t fit under the blue TRENCH' };

it('says what a path hits in one phrase', () => {
  expect(collisionFact([hubHit])).toBe('hits the blue HUB');
  expect(collisionFact([hubHit, wallHit, { code: 'jerk', message: 'Jerk' }])).toBe('hits the blue HUB and field wall');
  expect(collisionFact([hubHit, tooTall])).toBe('hits the blue HUB and doesn’t fit under the blue TRENCH');
});

describe('a collision in a routine', () => {
  const routine = { id: 'auto', name: 'Auto', nodes: [{ id: 'one', type: 'path', ref: 'Clear' }, { id: 'two', type: 'path', ref: 'Through' }] };
  const times = async () => {
    const durations = createLibraryDurations({ request: ({ path: doc }) => ({ cancel() {}, promise: Promise.resolve({ status: 'success',
      value: { prof: { totalTime: 1 }, finalTrajectory: plan(doc).trajectory } }) }) });
    durations.update({ paths: [clear, through], robot, field: project.field, plannerId: 'profiledSpline' }, { id: 'none', status: 'pending' });
    await vi.waitFor(() => expect(Object.values(durations.getSnapshot()).every((item) => item.status === 'ready')).toBe(true));
    return durations.getSnapshot();
  };
  it('marks the step and the routine, without blocking either', async () => {
    const known = await times();
    expect(known.Clear).not.toHaveProperty('collisions');
    expect(routineCollisionIssues(routine, known)).toEqual([{ nodeId: 'two', code: 'path-collision', severity: 'warning', message: 'Path hits the blue HUB' }]);
    expect(routineSummary(routine, [clear, through], known, robot, null)).toMatchObject({ status: 'ready', severity: 'warn', problems: expect.arrayContaining(['Through hits the blue HUB']) });
    expect(routineSummary({ ...routine, nodes: [routine.nodes[0]] }, [clear, through], known, robot, null).severity).toBeNull();
  });
  it('names what the path hits under its step, even while another step holds up the preview', () => {
    const issues = routineCollisionIssues(routine, { Through: { status: 'ready', collisions: [hubHit] } });
    const markup = renderToStaticMarkup(React.createElement(RoutinePanel, { routine, paths: [clear, through], issues,
      run: AUTO.buildRun(routine, [clear, through], robot, {}, 'profiledSpline', undefined, { status: 'error', values: {} }), running: false, acq: { outcomes: {} } }));
    expect(markup).toMatch(/data-id="two"[\s\S]*?rt-step-meta warn hits">Path hits the blue HUB</);
  });
  it('covers the path a generated step falls back to', () => {
    const generated = { nodes: [{ id: 'go', type: 'generateAndFollow', fallback: { id: 'back', type: 'path', ref: 'Through' } }] };
    expect(routineCollisionIssues(generated, { Through: { status: 'ready', collisions: [hubHit] } })).toMatchObject([{ nodeId: 'back' }]);
  });
});

describe('finding a way around', () => {
  const render = (patch) => renderToStaticMarkup(React.createElement(OptimizationPanel, { path: through, paths: [], state: { paths: {}, running: false },
    unitSystem: 'metric', mode: 'selected', baselineTime: 2, collisions: [hubHit], ...patch }));
  const route = { totalTimeS: 2.5, optimization: { fallback: false }, routeGeometry: { knots: [{}, {}, {}, {}], requiredPointIndices: [0, 3] } };

  it('offers a slower route because it clears the obstacle, and says what Apply changes', () => {
    const markup = render({ candidate: { finalTrajectory: route, routeSearch: { seedStatus: 'unknown' } }, entry: { status: 'success' } });
    expect(markup).toContain('Clears the blue HUB, 0.50 s slower');
    expect(markup).toContain('Apply adds 2 waypoints and reshapes the curve. Your waypoints, headings and stops stay.');
    expect(markup).toContain('>Apply new route</button>');
  });
  it('shows cancellable progress while it looks', () => {
    const markup = render({ state: { running: true, paths: { Through: { status: 'searching' } } } });
    expect(markup).toContain('Find a way around the blue HUB');
    expect(markup).toContain('<progress');
    expect(markup).toContain('>Cancel</button>');
  });
  it('says when no route was found and what to try next', () => {
    const quick = render({ searchStatus: 'no-candidate', entry: { status: 'success', deadline: 'common' } });
    expect(quick).toContain('No way around found');
    expect(quick).toContain('Search deeper, or move a waypoint away from the blue HUB and try again.');
    expect(quick).toMatch(/optimizer-main primary">Search deeper<\/button>/);
    const deep = render({ searchStatus: 'no-candidate', entry: { status: 'success', deadline: 'stress' } });
    expect(deep).toContain('Move a waypoint away from the blue HUB, or add one where the robot should go');
    expect(deep).toMatch(/optimizer-main primary">Try again<\/button>/);
  });
  it('names the waypoint to move instead of searching when it sits inside the obstacle', () => {
    const markup = render({ collisions: [{ ...hubHit, blockedWaypoint: 1 }] });
    expect(markup).toContain('End is too close to the blue HUB');
    expect(markup).toMatch(/optimizer-main primary" disabled="">Optimize<\/button>/);
  });

  it('finds a real route around the HUB, keeps what the user placed, and undoes as one step', () => {
    expect(collisionsOf(plan(through).issues)).toHaveLength(1);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    let found;
    try { found = optimizeRouteFinal({ path: through, robot }, { maximumEvaluations: 14 }).candidate; } finally { clock.mockRestore(); }
    const before = structuredClone(through), applied = applyRoute(through, found.routeGeometry);
    expect(through).toEqual(before);
    expect(collisionsOf(plan(applied).issues)).toEqual([]);
    const placed = applied.waypoints.filter((point) => !point.optimizerAdded);
    expect(placed.map(({ x, y, theta, thetaOn, stop }) => ({ x, y, theta, thetaOn, stop }))).toEqual(before.waypoints.map(({ x, y, theta, thetaOn, stop }) => ({ x, y, theta, thetaOn, stop })));
    // The editor records the whole path before Apply, as it does for every path edit.
    const history = createUndoHistory();
    let current = applied;
    history.record({ scope: pathScope(through.id), touches: [], path: before });
    const swap = (entry) => { const inverse = { ...entry, path: current }; current = entry.path; return inverse; };
    expect(history.undo(undoScopes('plan', through.id), swap)).toBe(true);
    expect(current).toEqual(before);
    expect(history.canUndo(undoScopes('plan', through.id))).toBe(false);
    history.redo(undoScopes('plan', through.id), swap);
    expect(current).toBe(applied);
  }, 60_000);

  // Beside the route, the middle of the HUB, and a point the drawn path drives over.
  it.each([{ x: 3.5, y: 3 }, { x: 3.645, y: 0 }, { x: 3.6, y: 0.1 }])('keeps an aimed path looking at the same point $x, $y', (point) => {
    const aimed = structuredClone(through); lookAtPath(aimed, point);
    expect(collisionsOf(plan(aimed).issues)).toHaveLength(1);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    let found;
    try { found = optimizeRouteFinal({ path: aimed, robot }, { maximumEvaluations: 14 }).candidate; } finally { clock.mockRestore(); }
    const applied = applyRoute(aimed, found.routeGeometry), planned = plan(applied);
    expect(planned).toMatchObject({ status: 'ok', issues: [] });
    expect(pathLookAt(applied)).toMatchObject({ point, others: [] });
    for (const sample of planned.trajectory.samples) {
      const off = Math.atan2(point.y - sample.y, point.x - sample.x) - sample.headingRad;
      expect(Math.abs(Math.atan2(Math.sin(off), Math.cos(off)))).toBeLessThan(1e-6);
    }
  }, 60_000);
});

describe('what Save reports', () => {
  const report = { total: 3, exported: 2, collisions: [], kept: ['Paths/Too-short.bdx'],
    leftOut: [{ id: 'short', name: 'Too short', reason: 'Optimized trajectory is infeasible', routines: ['Auto 1'],
      issue: { code: 'unreachable-acceleration', severity: 'error', f0: 0, f1: 1, message: 'Accel 91 m/s²' } }] };
  it('names a left-out path, why, the routine that needs it and the older file', () => {
    const notice = pathExportNotice(report);
    expect(notice).toMatchObject({ leftOut: 1, pathId: 'short', label: 'Too short left out. 2 of 3 paths exported' });
    expect(notice.detail).toBe('Too short was left out: Can’t speed up in time. Auto 1 uses it and can’t be exported until it’s fixed. Kept from an earlier save, so possibly out of date: Too-short.bdx.');
    const markup = renderToStaticMarkup(React.createElement(ProjectChip, { name: 'Autos', folderPath: '/team/Autos', status: 'saved', robotCode: { status: 'unlinked' }, actions: {}, leftOut: notice }));
    expect(markup).toContain('<span class="project-chip-bdx">1 path left out</span>');
    expect(markup).not.toContain('BDX failed');
    // A file the robot refused is an error of its own, and doesn't hide the path that was left out.
    const both = renderToStaticMarkup(React.createElement(ProjectChip, { name: 'Autos', folderPath: '/team/Autos', status: 'saved', bdxError: 'Right.bdx was left', robotCode: { status: 'unlinked' }, actions: {}, leftOut: notice }));
    expect(both).toContain('BDX failed'); expect(both).toContain('1 path left out');
    expect(pathExportNotice({ ...report, total: 4, leftOut: [...report.leftOut, { ...report.leftOut[0], id: 'other', name: 'Other' }] }).label).toBe('2 paths left out. 2 of 4 paths exported');
  });
  it('still names what the exported paths hit, and a last good file another path took over', () => {
    const { detail } = pathExportNotice({ ...report, kept: [], collisions: [{ id: 'Through', name: 'Through', issues: [hubHit] }], replaced: [{ file: 'Paths/Left.bdx', name: 'Too short' }] });
    expect(detail).toContain('Through was exported, but hits the blue HUB.');
    expect(detail).toContain('Left.bdx was the last good file of Too short and now holds the path with that name.');
  });
  it('says plainly when nothing exported', () => {
    expect(pathExportNotice({ ...report, total: 1, exported: 0, kept: [] })).toMatchObject({ label: 'No paths exported', detail: expect.stringContaining('weren’t changed') });
  });
  it('warns about a collision on a save that exported everything, and stays quiet otherwise', () => {
    const hit = pathExportNotice({ ...report, exported: 3, leftOut: [], kept: [], collisions: [{ id: 'Through', name: 'Through', issues: [hubHit] }] });
    expect(hit).toMatchObject({ leftOut: 0, pathId: 'Through', label: 'Saved. Through hits the blue HUB' });
    expect(pathExportNotice({ ...report, leftOut: [], collisions: [] })).toBeNull();
    expect(pathExportNotice(null)).toBeNull();
    // Its action is a real choice, so it never looks like a plain success.
    const notice = { id: 'saved-paths', ...hit, autoDismissMs: 8000, onExpire() {}, action: { label: 'Show path', onClick() {} } };
    expect(isConfirmation(notice)).toBe(false);
    expect(renderToStaticMarkup(React.createElement(FieldStatus, { notices: [notice] }))).toContain('>Show path</button>');
  });
});
