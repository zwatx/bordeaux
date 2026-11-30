import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { parseRoutineCapabilities, ROUTINE_CAPABILITIES_FILE, ROUTINE_CAPABILITIES_MAX_BYTES, ROUTINE_CAPABILITIES_REQUIRED } from '../core/routineCapabilities';
import { parseLabviewJson, safeLabviewPath } from './labviewProject';

export async function readRoutineCapabilities(projectFile: string | null) {
  if (!projectFile || path.extname(projectFile).toLowerCase() !== '.lvproj') {
    throw new Error(`Link a LabVIEW project and place ${ROUTINE_CAPABILITIES_FILE} beside its .lvproj file.`);
  }
  const target = await safeLabviewPath(path.dirname(projectFile), ROUTINE_CAPABILITIES_FILE);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(target, flags).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error(ROUTINE_CAPABILITIES_REQUIRED);
    if (error.code === 'ELOOP') throw new Error(`${ROUTINE_CAPABILITIES_FILE} must be a regular file beside the linked LabVIEW project.`);
    throw error;
  });
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.size > ROUTINE_CAPABILITIES_MAX_BYTES) throw new Error('Invalid Bordeaux routine capabilities manifest file.');
    const buffer = Buffer.alloc(stats.size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stats.size) throw new Error('The Bordeaux routine capabilities manifest changed while it was read. Try again.');
    const bytes = buffer.subarray(0, bytesRead);
    let raw: unknown;
    try {
      raw = parseLabviewJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes), ROUTINE_CAPABILITIES_FILE);
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof TypeError) {
        throw new Error('The Bordeaux routine capabilities manifest must contain valid UTF-8 JSON.');
      }
      throw error;
    }
    return { manifest: parseRoutineCapabilities(raw), hash: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    await file.close();
  }
}
