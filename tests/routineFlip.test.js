import { describe, expect, it } from 'vitest';
import { migrateLegacyCommandLoads } from '../src/core/project/commandPower';
import { buildWaypoints, createStarterProject } from '../src/core/project/defaults';
import { MAX_PROJECT_PATHS, MAX_PROJECT_ROUTINES } from '../src/core/validation';
import { PathLinks } from '../src/renderer/lib/pathLinks';
import { flipRoutine } from '../src/renderer/lib/routineFlip';
import { captureProjectChange, restoreProjectChange } from '../src/renderer/lib/undoHistory';

function fixture() {
  const project = createStarterProject();
  const paths = ['first', 'bridge', 'last'].map((id, index) => ({
    ...structuredClone(project.paths[0]), id, name: id,
    waypoints: buildWaypoints([{ x: index === 0 ? 1 : 3, y: 2 }, { x: index === 0 ? 3 : 6, y: 2 }]),
  }));
  project.paths = paths;
  project.editor.activePathId = paths[0].id;
  const routine = project.routines[0];
  routine.nodes = [paths[0], paths[2]].map((path) => ({ id: path.id, type: 'path', ref: path.id }));
  return { project, routine, paths };
}

describe('flipping a routine', () => {
  it.each(['paths', 'routines'])('checks the project %s limit before making copies', (list) => {
    const { project, routine } = fixture();
    const limit = list === 'paths' ? MAX_PROJECT_PATHS : MAX_PROJECT_ROUTINES;
    project[list].push(...Array.from({ length: limit - project[list].length }, (_, index) => ({
      ...project[list][0], id: 'unused-' + index, name: 'Unused ' + index,
    })));
    expect(() => flipRoutine(project, routine.id, 'horizontal', 'Flipped')).toThrow(new RegExp('1,024 ' + list));
    expect(project[list]).toHaveLength(limit);
  });

  it('keeps copied points connected through a bridge path left in the original project', () => {
    const { project, routine, paths: [first, bridge, last] } = fixture();
    bridge.waypoints[0].positionLink = last.waypoints[0].positionLink = 'shared-start';
    project.pathLinks = [{ id: 'endpoint', fromPathId: first.id, toPathId: bridge.id }];
    const flipped = flipRoutine(project, routine.id, 'horizontal', 'Flipped');
    const [start, finish] = flipped.routines[1].nodes.map((node) => node.ref);

    expect(PathLinks.positionMembers(flipped, start, first.waypoints.length - 1)).toEqual([{ pathId: finish, index: 0 }]);
    expect(PathLinks.positionMembers(flipped, last.id, 0)).toContainEqual({ pathId: first.id, index: first.waypoints.length - 1 });
  });

  it('preserves estimates copied to each use after the flip through undo and redo', () => {
    const { project, routine, paths } = fixture();
    project.robot.driveModel.commandLoads = [{ commandId: 'shoot', currentA: 10, runTimeS: 1 }];
    routine.nodes.push({ id: 'shot', type: 'function', cat: 'command', invocation: { commandId: 'shoot', arguments: {} } });
    const flipped = flipRoutine(project, routine.id, 'horizontal', 'Flipped');
    const { change } = captureProjectChange(project, flipped, paths[0].id);
    const copied = migrateLegacyCommandLoads(flipped);
    expect(copied.routines[0].nodes.at(-1).invocation.power).toBeDefined();

    const undone = restoreProjectChange(copied, change);
    expect(undone.routines).toEqual([copied.routines[0]]);
    const redo = captureProjectChange(copied, undone, paths[0].id);
    expect(restoreProjectChange(undone, redo.change).routines).toEqual(copied.routines);
  });
});
