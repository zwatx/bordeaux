import { describe, expect, it } from 'vitest';
import { routineSummary } from '../src/renderer/lib/routineSummary';

describe('routine library summaries', () => {
  it('uses the catalog label at the runtime motion boundary', () => {
    const routine = { nodes: [{ id: 'run', type: 'driveCommand', timeoutS: 1, invocation: { commandId: 'move', arguments: {} } }] };
    const catalog = { commands: [{ id: 'move', label: 'Drive to vision target', parameters: [] }] };
    expect(routineSummary(routine, [], {}, {}, catalog).title).toContain('Preview ends at Drive to vision target');
  });

  it('reads paths and catalog commands a bounded number of times across many steps', () => {
    let pathReads = 0, commandReads = 0;
    const paths = [{ get id() { pathReads++; return 'drive'; }, name: 'Drive', waypoints: [{}, {}] }];
    const catalog = { commands: [{ get id() { commandReads++; return 'move'; }, parameters: [] }] };
    const routine = { nodes: Array.from({ length: 100 }, (_, index) => [
      { id: 'p' + index, type: 'path', ref: 'drive' },
      { id: 'c' + index, type: 'function', cat: 'command', invocation: { commandId: 'move', arguments: {} } },
    ]).flat() };
    expect(routineSummary(routine, paths, {}, {}, catalog).status).toBe('pending');
    expect(pathReads).toBeLessThan(10);
    expect(commandReads).toBeLessThan(10);
  });
  it('shows a warning for an unsupported runtime generator', () => {
    const routine = { nodes: [{ id: 'run', type: 'generatedTrajectory', generatorId: 'vision' }] };
    const summary = routineSummary(routine, [], {}, {}, null);
    expect(summary).toMatchObject({ status: 'ready', severity: 'warn' });
    expect(summary.title).toContain('Unsupported saved definition');
  });

  it('does not wait for the library to time a saved trajectory embedded in a legacy step', () => {
    const routine = { nodes: [{ id: 'run', type: 'function', cat: 'generate',
      preview: { id: 'reference', name: 'Saved path', waypoints: [{}, {}] } }] };
    expect(routineSummary(routine, [], {}, {}, null)).toMatchObject({ status: 'unavailable', severity: 'warn' });
  });
});
