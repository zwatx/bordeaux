import { isRoutineMotion } from "../routineMotion";

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Inspect only actual authored node positions, using normalization's effective
 * routine source. Wrapper/opaque payload fields never acquire node semantics. */
export function routineFeaturesRequireV11(project: unknown): boolean {
  return hasRoutineFeature(project, node => {
    if (node.type === 'repeat' || node.type === 'end' || node.type === 'group') return true;
    const command = node.type === 'function' && node.cat === 'command';
    const wait = node.type === 'builtin' && node.builtinId === 'bordeaux.wait';
    return ((command || wait) && Object.hasOwn(node, 'ends'))
      || (command && record(node.invocation) && Object.hasOwn(node.invocation, 'loop'));
  });
}

function hasRoutineFeature(project: unknown, matches: (node: Record<string, unknown>) => boolean): boolean {
  if (!record(project)) return false;
  const routines = Array.isArray(project.routines) && project.routines.length
    ? project.routines : record(project.routine) ? [project.routine] : [];
  // Match source validity bounds without inspecting ignored or invalid wrappers.
  for (const routine of routines.slice(0, 1024)) {
    if (!record(routine) || !Array.isArray(routine.nodes)) continue;
    const pending = [{ nodes: routine.nodes, index: 0, depth: 0 }];
    let count = 0;
    while (pending.length && count < 100000) {
      const frame = pending[pending.length - 1];
      if (frame.depth > 64 || frame.index >= frame.nodes.length) { pending.pop(); continue; }
      const node: unknown = frame.nodes[frame.index++]; count++;
      if (!record(node)) continue;
      if (matches(node)) return true;
      const command = node.type === 'function' && node.cat === 'command';
      const children: unknown[] = [];
      if (node.type === 'repeat' || node.type === 'group') children.push(node.nodes);
      if (node.type === 'decision') children.push(node.then, node.else);
      if (command && record(node.outputBranch) && Array.isArray(node.outputBranch.routes)) {
        for (const route of node.outputBranch.routes.slice(0, 256)) if (record(route)) children.push(route.nodes);
      }
      if (node.type === 'generatedTrajectory' && record(node.fallback) && node.fallback.type === 'branch') children.push(node.fallback.nodes);
      for (const nodes of children) if (Array.isArray(nodes)) pending.push({ nodes, index: 0, depth: frame.depth + 1 });
    }
  }
  return false;
}

export function routineUsesMotion(routine: unknown): boolean {
  return projectUsesRoutineMotion({ routines: [routine] });
}

export function projectUsesRoutineMotion(project: unknown): boolean {
  return hasRoutineFeature(project, node => hasRuntimeMotionInstruction(node)
    || (node.type === 'function' && node.cat === 'command' && node.driveUsage !== undefined));
}

function hasRuntimeMotionInstruction(node: Record<string, unknown>): boolean {
  return isRoutineMotion(node) || (node.type === 'path' && node.startPoseCheck !== undefined);
}

export function routineRequiresMotionRuntime(routine: unknown): boolean {
  return hasRoutineFeature({ routines: [routine] }, hasRuntimeMotionInstruction);
}

/** Retain a newer version once adopted; codec owns rejection of unsupported versions. */
export function promoteRoutineProjectSchema<T extends { schemaVersion?: string }>(project: T): T {
  if ((project.schemaVersion === undefined || ['1.0', '1.1', '1.2', '1.3'].includes(project.schemaVersion))
    && projectUsesRoutineMotion(project)) return { ...project, schemaVersion: '1.4' };
  return (project.schemaVersion === undefined || project.schemaVersion === '1.0') && routineFeaturesRequireV11(project)
    ? { ...project, schemaVersion: '1.1' } : project;
}
