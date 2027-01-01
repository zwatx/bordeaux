import { randomUuid } from "./randomUuid";
import type { ControlPoint, RobotConfig, RobotPart } from "./types";

/** The robot's intake, when it is set up. Every robot's intake has this id, so a path keeps working on another robot. */
export const INTAKE_PART_ID = "intake";
/** Most parts one robot holds besides its intake. Adding past it leaves the robot as it is. */
export const PART_LIMIT = 16;
/** Longest part name the editor accepts. */
export const PART_NAME_MAX = 40;
/** Accepted forward and left offsets from the robot center, meters. Validation and the Robot page both read it. */
export const PART_OFFSET_M = { min: -2, max: 2 } as const;

const finitePoint = (point: ControlPoint | undefined): point is ControlPoint => Number.isFinite(point?.x) && Number.isFinite(point?.y);

/**
 * Every part of the robot a waypoint can put on a field point: the intake, then the robot's own parts. Empty on a
 * robot with neither. Reads unvalidated robots too, so a part it can't place is left out.
 */
export function robotParts(robot: RobotConfig): RobotPart[] {
  const intake = robot.planning?.intake, own = Array.isArray(robot.parts) ? robot.parts : [];
  return [
    ...(finitePoint(intake?.centerM) ? [{ id: INTAKE_PART_ID, name: intake!.name || "Intake", centerM: intake!.centerM }] : []),
    ...own.filter((part) => finitePoint(part?.centerM) && part.id !== INTAKE_PART_ID),
  ];
}

/** Adds a part at the front edge of the frame, named "Part N" with the first free number. */
export function addPart(robot: RobotConfig): RobotConfig {
  const parts = robot.parts ?? [];
  if (parts.length >= PART_LIMIT) return robot;
  const used = new Set(robotParts(robot).map((part) => part.name.toLowerCase()));
  let number = parts.length + 1;
  while (used.has(`part ${number}`)) number += 1;
  return { ...robot, parts: [...parts, { id: `part_${randomUuid()}`, name: `Part ${number}`, centerM: { x: Math.min(robot.l / 2, PART_OFFSET_M.max), y: 0 } }] };
}

/** Removes a part. Removing the last one removes the list. */
export function removePart(robot: RobotConfig, id: string): RobotConfig {
  if (!robot.parts?.some((part) => part.id === id)) return robot;
  const { parts, ...rest } = robot;
  const kept = parts!.filter((part) => part.id !== id);
  return kept.length ? { ...rest, parts: kept } : rest;
}

/** Changes a part's name or place; its id stays. An empty name, or one another part has, leaves the robot as it is. */
export function updatePart(robot: RobotConfig, id: string, patch: Partial<Omit<RobotPart, "id">>): RobotConfig {
  const parts = robot.parts;
  if (!parts?.some((part) => part.id === id)) return robot;
  const change = { ...patch };
  if (change.name !== undefined) {
    const name = change.name.trim().slice(0, PART_NAME_MAX).trimEnd();
    if (!name || robotParts(robot).some((part) => part.id !== id && part.name.toLowerCase() === name.toLowerCase())) return robot;
    change.name = name;
  }
  return { ...robot, parts: parts.map((part) => part.id === id ? { ...part, ...change, id } : part) };
}
