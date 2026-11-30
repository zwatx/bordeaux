import { utf8ByteLength } from './bytes';

export const ROUTINE_CAPABILITIES_FILE = 'Bordeaux Routine Capabilities.json';
export const ROUTINE_CAPABILITIES_REQUIRED = `Place ${ROUTINE_CAPABILITIES_FILE} beside the linked LabVIEW project (.lvproj), then try again.`;
export const ROUTINE_CAPABILITIES_MAX_BYTES = 1024 * 1024;
export interface RoutineCapabilityCommand {
  id: string;
  vi: string;
  wrapper: string;
  kind: 0 | 1 | 2;
  pathResult: string;
}

export interface RoutineCapabilities {
  schema: 'bordeaux-routine-capabilities/1';
  routineRuntimeVersion: 3;
  commands: RoutineCapabilityCommand[];
  motionLimits: { speedMps: number; accelerationMps2: number; omegaRadps: number; forceN: number };
}

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
const text = (value: unknown, limit: number): value is string => typeof value === 'string' && Boolean(value.trim()) && !value.includes('\0') && utf8ByteLength(value) <= limit;
const basename = (value: unknown): value is string => text(value, 256) && /^[^\\/:]+\.vi$/i.test(value);

export function parseRoutineCapabilities(raw: unknown): RoutineCapabilities {
  if (!record(raw) || raw.schema !== 'bordeaux-routine-capabilities/1' || raw.routineRuntimeVersion !== 3 || !Array.isArray(raw.commands) || raw.commands.length > 4096) {
    throw new Error('The LabVIEW project needs a Bordeaux routine capabilities manifest for runtime version 3.');
  }
  const limits = raw.motionLimits;
  if (!record(limits) || !positive(limits.speedMps) || !positive(limits.accelerationMps2) || !positive(limits.omegaRadps) || !positive(limits.forceN)) {
    throw new Error('The Bordeaux routine capabilities manifest needs finite positive motion limits.');
  }
  const ids = new Set<string>(), vis = new Set<string>(), commands: RoutineCapabilityCommand[] = [];
  for (const row of raw.commands) {
    if (!record(row) || !text(row.id, 1024) || !basename(row.vi)
      || !basename(row.wrapper)
      || (row.kind !== 0 && row.kind !== 1 && row.kind !== 2)
      || (row.kind === 2 ? !text(row.pathResult, 1024) || row.pathResult.length > 256 : row.pathResult !== '')) {
      throw new Error('Invalid command registration in the Bordeaux routine capabilities manifest.');
    }
    const vi = row.vi.toLowerCase();
    if (row.wrapper.toLowerCase() !== vi.replace(/\.vi$/, '_wrapper.vi')) {
      throw new Error('A Bordeaux routine capability wrapper must use the original VI name with the _wrapper suffix.');
    }
    if (ids.has(row.id) || vis.has(vi)) throw new Error('Ambiguous command registrations in the Bordeaux routine capabilities manifest.');
    ids.add(row.id); vis.add(vi);
    commands.push({ id: row.id, vi: row.vi, wrapper: row.wrapper, kind: row.kind, pathResult: row.pathResult as string });
  }
  return { schema: raw.schema, routineRuntimeVersion: raw.routineRuntimeVersion, commands,
    motionLimits: { speedMps: limits.speedMps, accelerationMps2: limits.accelerationMps2, omegaRadps: limits.omegaRadps, forceN: limits.forceN } };
}
