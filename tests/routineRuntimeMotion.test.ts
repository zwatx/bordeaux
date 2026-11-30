import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildRoutineRuntime, ROUTINE_RUNTIME_SCHEMA_V3 } from '../src/core/export/routineRuntime';
import { parseRoutineCapabilities, ROUTINE_CAPABILITIES_FILE } from '../src/core/routineCapabilities';
import type { RoutineGenerateAndFollowNode, RoutineNode } from '../src/core/types';
import { readRoutineCapabilities } from '../src/electron/routineCapabilitiesFile';
import { routineBindingsFromBinary } from '../src/electron/routineBindings';
import { routineCommandIds } from '../src/electron/routineSelection';
import { routineRuntimeFixture } from './fixtures/routineRuntimeFixture';

const guard = { distanceM: .1, headingRad: .2 };

function fixture() {
  const f = routineRuntimeFixture();
  const drive = f.invocation(), generate = { ...f.invocation(), commandId: 'gen' }, mechanism = { ...f.invocation(), commandId: 'mechanism' };
  for (const [id, name] of [[generate.commandId, 'Generator.vi'], [mechanism.commandId, 'Mechanism.vi']]) {
    const command = structuredClone(f.command);
    command.id = id;
    command.labviewConnector!.file = 'Commands/' + name;
    f.binary.catalog.commands.push(command);
  }
  const manifest = parseRoutineCapabilities({
    schema: 'bordeaux-routine-capabilities/1', routineRuntimeVersion: 3,
    commands: [
      { id: drive.commandId, vi: 'Inspect.vi', wrapper: 'Inspect_wrapper.vi', kind: 1, pathResult: '' },
      { id: generate.commandId, vi: 'Generator.vi', wrapper: 'Generator_wrapper.vi', kind: 2, pathResult: 'Trajectory' },
      { id: mechanism.commandId, vi: 'Mechanism.vi', wrapper: 'Mechanism_wrapper.vi', kind: 0, pathResult: '' },
    ],
    motionLimits: { speedMps: 2, accelerationMps2: 3, omegaRadps: 4, forceN: 5 },
  });
  const ref = f.project.paths[0].id;
  const motion: RoutineNode = { id: 'drive', type: 'driveCommand', invocation: drive, timeoutS: .02 };
  const follow: RoutineGenerateAndFollowNode = { id: 'generate', type: 'generateAndFollow', invocation: generate, timeoutS: 15, pathResult: 'Trajectory',
    fallback: { id: 'fallback', type: 'path', ref, startPoseCheck: guard } };
  const fixed: RoutineNode = { id: 'return', type: 'path', ref, startPoseCheck: guard };
  const nodes: RoutineNode[] = [
    { id: 'parallel', type: 'group', mode: 'parallel', nodes: [motion, { id: 'mechanism', type: 'function', cat: 'command', invocation: mechanism, driveUsage: 'none' }] },
    follow, fixed,
  ];
  f.project.routines[0].nodes = nodes;
  const bindings = routineBindingsFromBinary(f.binary, routineCommandIds(f.project, 'routine'));
  const build = () => buildRoutineRuntime(f.project, 'routine', bindings, manifest);
  return { ...f, manifest, bindings, motion, follow, fixed, nodes, build };
}

describe('BDR runtime motion', () => {
  it('encodes sparse metadata on ordinary graph nodes and embeds a shared fallback path once', () => {
    const f = fixture(), source = structuredClone(f.project);
    const d = f.build().document;
    expect(f.project).toEqual(source);
    expect(routineCommandIds(f.project, 'routine')).toEqual(new Set([f.manifest.commands[0].id, 'gen', 'mechanism']));
    expect(d.schema).toBe(ROUTINE_RUNTIME_SCHEMA_V3);
    expect(d.nodes.map(({ id, op, path, command, loop, limit }) => [id, op, path, command, loop, limit])).toEqual([
      ['parallel', 8, -1, -1, 0, 0], ['drive', 2, -1, 0, 0, 0], ['mechanism', 2, -1, 1, 0, 0],
      ['generate', 2, -1, 2, 0, 0], ['return', 1, 0, -1, 0, 0],
    ]);
    expect(d.motion).toEqual([
      { node: 1, kind: 1, commandId: f.manifest.commands[0].id, timeoutS: .02, pathResult: '', path: -1, distanceM: 0, headingRad: 0 },
      { node: 2, kind: 0, commandId: 'mechanism', timeoutS: 0, pathResult: '', path: -1, distanceM: 0, headingRad: 0 },
      { node: 3, kind: 2, commandId: 'gen', timeoutS: 15, pathResult: 'Trajectory', path: 0, ...guard },
      { node: 4, kind: 3, commandId: '', timeoutS: 0, pathResult: '', path: 0, ...guard },
    ]);
    expect(d.commands.map(command => command.vi)).toEqual(['Inspect.vi', 'Mechanism.vi', 'Generator.vi']);
    expect(d.paths).toHaveLength(1);
    expect(JSON.stringify(d)).not.toMatch(/_wrapper\.vi|forceN/);
  });

  it('encodes generation with no fallback and leaves a declaration alone on /1', () => {
    const f = fixture();
    f.project.routines[0].nodes = [f.follow];
    expect(f.build().document.nodes).toHaveLength(1);
    expect(f.build().document.paths).toHaveLength(1);
    expect(f.build().document.motion?.[0]).toMatchObject({ path: 0, ...guard });
    delete f.follow.fallback;
    expect(f.build().document.motion?.[0]).toMatchObject({ path: -1, distanceM: 0, headingRad: 0 });
    const group = f.nodes[0];
    if (group.type !== 'group') throw new Error('Expected test group');
    f.project.routines[0].nodes = [group.nodes[1]];
    expect(f.build().document).toMatchObject({ schema: 'bordeaux-routine-runtime/1' });
    expect(f.build().document).not.toHaveProperty('motion');
  });

  it('checks path guards after nested commands, over repeat passes, and on generation fallback', () => {
    const f = fixture();
    f.project.routines[0].nodes = [f.nodes[0], { ...f.fixed, startPoseCheck: undefined } as RoutineNode];
    expect(f.build).toThrow(/return needs a start-pose check/);
    f.project.routines[0].nodes = [{ id: 'repeat', type: 'repeat', times: 2, nodes: [{ ...f.fixed, startPoseCheck: undefined } as RoutineNode, f.motion] }];
    expect(f.build).toThrow(/return needs a start-pose check/);
    f.project.routines[0].nodes = [f.follow];
    f.follow.fallback!.startPoseCheck = { distanceM: .1, headingRad: Math.PI + .01 };
    expect(f.build).toThrow(/heading tolerance/);
  });

  it('rejects two drive leaves even when one sequence owns the parallel branch', () => {
    const f = fixture();
    f.project.routines[0].nodes = [{ id: 'parallel', type: 'group', mode: 'parallel', nodes: [
      { id: 'sequence', type: 'group', mode: 'sequential', nodes: [f.motion, { ...f.motion, id: 'second' }] },
    ] }];
    expect(f.build).toThrow(/at most one drive command, including inside sequential groups/);
  });

  it.each(['parallel', 'sequential'] as const)('rejects generate and follow inside a %s group before lowering', mode => {
    const f = fixture();
    f.project.routines[0].nodes = [{ id: 'group', type: 'group', mode, nodes: [f.follow] }];
    expect(f.build).toThrow(/Generate and follow cannot run inside a group/);
  });

  it('requires drive-free declarations even for commands sharing a sequence branch with the drive command', () => {
    const f = fixture();
    f.project.routines[0].nodes = [{ id: 'parallel', type: 'group', mode: 'parallel', nodes: [
      { id: 'sequence', type: 'group', mode: 'sequential', nodes: [f.motion, {
        id: 'mechanism', type: 'function', cat: 'command', invocation: { commandId: 'mechanism', arguments: {} },
      }] },
    ] }];
    expect(f.build).toThrow(/must explicitly declare/);
  });

  it('rejects output comparisons sourced from runtime motion', () => {
    const f = fixture();
    f.project.routines[0].nodes = [{ id: 'repeat', type: 'repeat', nodes: [f.motion],
      until: { source: 'output', nodeId: 'drive', output: 'Result', schema: f.command.outputs![0].schema, operator: 'eq', value: '0' },
    }];
    expect(f.build).toThrow(/cannot produce command comparisons/);
  });

  it('keeps wrapper-only context out of drive and generation arguments, including inspected defaults', () => {
    const f = fixture();
    f.motion.invocation!.arguments['Bordeaux Drive Token'] = 1;
    expect(f.build).toThrow(/reserved wrapper control Bordeaux Drive Token/);
    delete f.motion.invocation!.arguments['Bordeaux Drive Token'];
    f.bindings.commands.gen.inputs[0].name = 'Bordeaux Result File';
    expect(f.build).toThrow(/reserved wrapper control Bordeaux Result File/);
  });

  it('rejects a registered motion VI as an ordinary command even if the catalog ID changed', () => {
    const f = fixture(), commandId = f.command.id;
    f.manifest.commands[0].id = 'different-catalog-id';
    f.project.routines[0].nodes = [{ id: 'ordinary', type: 'function', cat: 'command', invocation: { commandId, arguments: {} } }, f.fixed];
    expect(f.build).toThrow(/registered for runtime motion and must be used in its registered motion step/);
  });

  it('requires exact installed VI and key matches, explicit drive-free registrations and a bounded timeout', () => {
    const f = fixture();
    expect(() => buildRoutineRuntime(f.project, 'routine', f.bindings)).toThrow(/Place Bordeaux Routine Capabilities\.json beside the linked LabVIEW project/);
    f.manifest.commands[0].vi = 'inspect.vi';
    expect(f.build).toThrow(/does not match/);
    f.manifest.commands[0].vi = 'Inspect.vi';
    f.follow.pathResult = 'trajectory';
    expect(f.build).toThrow(/does not match/);
    f.follow.pathResult = 'Trajectory';
    f.follow.timeoutS = 15.01;
    expect(f.build).toThrow(/0.02 to 15 seconds/);
    f.follow.timeoutS = 15;
    f.manifest.commands.pop();
    expect(f.build).toThrow(/Command mechanism does not match/);
  });
});

describe('linked NI routine capabilities evidence', () => {
  it('loads the manifest beside the project, detects byte changes and rejects ambiguous or malformed evidence', async () => {
    const { manifest } = fixture();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'bordeaux-routine-capabilities-'));
    const project = path.join(dir, 'Robot.lvproj'), file = path.join(dir, ROUTINE_CAPABILITIES_FILE);
    try {
      await expect(readRoutineCapabilities(project)).rejects.toThrow(/Place Bordeaux Routine Capabilities\.json beside the linked LabVIEW project/);
      await writeFile(file, JSON.stringify(manifest));
      const initial = await readRoutineCapabilities(project);
      expect(initial.manifest).toEqual(manifest);
      await writeFile(file, JSON.stringify(manifest, null, 2));
      expect((await readRoutineCapabilities(project)).hash).not.toBe(initial.hash);
      manifest.commands.push({ ...manifest.commands[0], id: 'duplicate-vi' });
      await writeFile(file, JSON.stringify(manifest));
      await expect(readRoutineCapabilities(project)).rejects.toThrow(/Ambiguous command registrations/);
      manifest.commands.pop();
      manifest.commands.push({ ...manifest.commands[0], vi: 'Duplicate ID.vi', wrapper: 'Duplicate ID_wrapper.vi' });
      expect(() => parseRoutineCapabilities(manifest)).toThrow(/Ambiguous command registrations/);
      manifest.commands.pop();
      const properWrapper = manifest.commands[0].wrapper;
      manifest.commands[0].wrapper = 'Unrelated.vi';
      expect(() => parseRoutineCapabilities(manifest)).toThrow(/original VI name with the _wrapper suffix/);
      manifest.commands[0].wrapper = properWrapper;
      manifest.motionLimits.forceN = 0;
      expect(() => parseRoutineCapabilities(manifest)).toThrow(/finite positive motion limits/);
      await writeFile(file, '{"schema":"bordeaux-routine-capabilities/1",' + JSON.stringify(manifest).slice(1));
      await expect(readRoutineCapabilities(project)).rejects.toThrow(/duplicate JSON key schema/);
      await writeFile(file, '{');
      await expect(readRoutineCapabilities(project)).rejects.toThrow(/valid UTF-8 JSON/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

it('names the required linked project and refuses a symlinked or non-file manifest', async () => {
  await expect(readRoutineCapabilities(null)).rejects.toThrow(/Link a LabVIEW project and place Bordeaux Routine Capabilities\.json/);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bordeaux-routine-capabilities-path-'));
  try {
    const linked = path.join(dir, 'linked'), outside = path.join(dir, 'outside.json');
    await mkdir(linked);
    const project = path.join(linked, 'Robot.lvproj'), file = path.join(linked, ROUTINE_CAPABILITIES_FILE);
    await writeFile(outside, JSON.stringify(fixture().manifest));
    await symlink(outside, file, 'file');
    await expect(readRoutineCapabilities(project)).rejects.toThrow(/must use regular files/);
    await rm(file);
    await mkdir(file);
    await expect(readRoutineCapabilities(project)).rejects.toThrow(/must use regular files/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
