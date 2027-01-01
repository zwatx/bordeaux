import { cornerAngle } from "../../math/geometry";
import { waypointHeadingSemantics } from "../../math/waypointHeading";
import type { PathDoc, RotationDirection } from "../../types";
import { segmentHeadingLaws } from "../headingTransitions";
import type { AimPartAtPointRule } from "./types";

const DEG = Math.PI / 180;
export const LOOK_AT_DEFAULT_TOL_RAD = 2.0 * DEG;

export interface WaypointHeadingSpec {
  /** Whether robot velocity and angular velocity must be zero at this waypoint. */
  isStopped: boolean;
  /**
   * Whether incoming and outgoing headings are decoupled via a coincident seam node pair
   * `(wpArrNode[w], wpDepNode[w] = wpArrNode[w] + 1)` with no dynamics interval between them.
   * True for `w === 0` with `turnInPlace`, and interior stopped waypoints with `turnInPlace`,
   * distinct incoming/outgoing heading laws, or a non-smooth `tangent` corner.
   */
  hasStationaryHeadingBreak: boolean;
  /** Whether arrival node heading is fixed to `arrHeadingRad`. */
  arrFixHeading: boolean;
  /** Arrival fixed heading (radians, already shifted by `+pi` if `driveBackward`). */
  arrHeadingRad: number;
  /** Rotation direction for incoming moving turn into arrival heading. */
  arrRotDir?: RotationDirection;
  /** Whether departure node heading (when `hasStationaryHeadingBreak`) is fixed to `depHeadingRad`. */
  depFixHeading: boolean;
  /** Departure fixed heading (radians, already shifted by `+pi` if `driveBackward`). */
  depHeadingRad: number;
}

export interface CompiledHeadingPlan {
  driveBackward: boolean;
  /** `+Math.PI` when `driveBackward`, else `0`. */
  revRad: number;
  /** `+1` forward, `-1` backward for tangent forward-dot alignment. */
  tangentSign: 1 | -1;
  /** Effective segment heading law strings (`"manual" | "targets" | "tangent" | "lookAt:x:y"`). */
  segmentLaws: string[];
  segTangent: boolean[];
  segTargetsActive: boolean[];
  segManualActive: boolean[];
  waypoints: WaypointHeadingSpec[];
  /** Automatic `AimPartAtPointRule` entries synthesized from Bordeaux `segmentLookAt` segments. */
  lookAtAimRules: AimPartAtPointRule[];
  /** Effective requested endpoint speeds (zero when endpoint is stopped or has stationary action). */
  startVelReq: number;
  goalVelReq: number;
}

/**
 * Compile full Bordeaux heading semantics into per-waypoint and per-segment NLP specifications:
 * - Honors `waypointHeadingSemantics` (`thetaOn`, free headings, endpoint ownership)
 * - Shifts ALL physical headings by `+Math.PI` when `pathDoc.driveBackward` is true
 * - Inserts coincident heading-break seam node pairs `(k_arr, k_dep)` for explicit `turnInPlace`
 *   and implicit stationary heading transitions (law change or tangent corner at a stopped waypoint)
 * - Translates `segmentLookAt` into `AimPartAtPointRule` with `yawOffsetRad = revRad`
 */
export function compileHeadingPlan(pathDoc: PathDoc): CompiledHeadingPlan {
  const wps = pathDoc.waypoints;
  const segCount = wps.length - 1;
  const driveBackward = Boolean(pathDoc.driveBackward);
  const revRad = driveBackward ? Math.PI : 0;
  const tangentSign: 1 | -1 = driveBackward ? -1 : 1;
  const segmentLaws = segmentHeadingLaws(pathDoc, false);
  const segTangent = segmentLaws.map((l) => l === "tangent");
  const segTargetsActive = segmentLaws.map((l) => l === "targets");
  const segManualActive = segmentLaws.map((l) => l === "manual");

  const hasStartAction = Boolean(wps[0].turnInPlace || wps[0].jiggle || (wps[0].stop && (wps[0].wait ?? 0) > 0));
  const hasGoalAction = Boolean(
    wps[segCount].turnInPlace || wps[segCount].jiggle || (wps[segCount].stop && (wps[segCount].wait ?? 0) > 0),
  );
  const startVelReq = wps[0].stop || hasStartAction ? 0 : Math.max(0, pathDoc.startVel || 0);
  const goalVelReq = wps[segCount].stop || hasGoalAction ? 0 : Math.max(0, pathDoc.goalVel || 0);

  const waypoints: WaypointHeadingSpec[] = [];
  for (let w = 0; w < wps.length; w += 1) {
    const wp = wps[w];
    const sem = waypointHeadingSemantics(wp, w, segmentLaws);
    const isStart = w === 0;
    const isEnd = w === segCount;
    const isStopped = isStart
      ? startVelReq <= 1e-4
      : isEnd
        ? goalVelReq <= 1e-4
        : Boolean(wp.stop || wp.turnInPlace || wp.jiggle);

    let hasStationaryHeadingBreak = false;
    if (isStart && wp.turnInPlace) {
      hasStationaryHeadingBreak = true;
    } else if (!isStart && !isEnd && isStopped) {
      const incomingLaw = segmentLaws[w - 1];
      const outgoingLaw = segmentLaws[w];
      const corner = outgoingLaw === "tangent" ? cornerAngle(wps, w) : undefined;
      if (
        Boolean(wp.turnInPlace)
        || incomingLaw !== outgoingLaw
        || (corner !== undefined && Math.abs(corner) > 1e-3)
      ) {
        hasStationaryHeadingBreak = true;
      }
    }

    const thetaRad = wp.theta * DEG + revRad;
    const turnTargetRad = wp.turnInPlace ? wp.turnInPlace.headingDeg * DEG + revRad : thetaRad;

    // Arrival heading constraint
    let arrFixHeading = sem.arrival;
    if (isStart && wp.turnInPlace) {
      // Starting waypoint with turnInPlace starts at wp[0].theta (+ rev), then rotates to turnInPlace.headingDeg
      arrFixHeading = true;
    }
    // Departure heading constraint (used only when hasStationaryHeadingBreak is true)
    let depFixHeading = false;
    let depHeadingRad = thetaRad;
    if (hasStationaryHeadingBreak) {
      if (wp.turnInPlace) {
        depFixHeading = true;
        depHeadingRad = turnTargetRad;
      } else if (!isEnd) {
        const outLaw = segmentLaws[w];
        if ((outLaw === "manual" || outLaw === "targets") && wp.thetaOn) {
          depFixHeading = true;
          depHeadingRad = thetaRad;
        }
      }
    }

    waypoints.push({
      isStopped,
      hasStationaryHeadingBreak,
      arrFixHeading,
      arrHeadingRad: thetaRad,
      arrRotDir: wp.rotationDirection,
      depFixHeading,
      depHeadingRad,
    });
  }

  const lookAtAimRules: AimPartAtPointRule[] = [];
  for (let s = 0; s < segCount; s += 1) {
    const la = wps[s].segmentLookAt;
    if (segmentLaws[s].startsWith("lookAt:") && la) {
      lookAtAimRules.push({
        kind: "aimPartAtPoint",
        targetM: { x: la.x, y: la.y },
        yawOffsetRad: revRad,
        toleranceRad: LOOK_AT_DEFAULT_TOL_RAD,
        startWaypoint: s,
        endWaypoint: s + 1,
        label: `Look at (${la.x.toFixed(2)}, ${la.y.toFixed(2)})`,
      });
    }
  }

  return {
    driveBackward,
    revRad,
    tangentSign,
    segmentLaws,
    segTangent,
    segTargetsActive,
    segManualActive,
    waypoints,
    lookAtAimRules,
    startVelReq,
    goalVelReq,
  };
}
