import { expect, it } from 'vitest';
import { buildWaypoints, createDemoProject } from '../src/core/project/defaults';
import { densifyRobotSamples } from '../src/core/export/robotSamples';
import { getPlanner } from '../src/core/planners';
import { wrapRadians } from '../src/core/math/angles';
import { editingPoseAtTime } from '../src/renderer/assets/editing-planning';
import { AUTO } from '../src/renderer/lib/routineModel';

it('turns the robot on screen as the exported samples do', () => {
  const { robot, paths: [path] } = createDemoProject();
  // Nearly the whole turn happens between two planned samples, where a steady turn would be 9 degrees off.
  Object.assign(path, { headingMode: 'targets', markers: [], ranges: [], targets: [{ f: 0.0025, deg: 90 }],
    waypoints: buildWaypoints([{ x: 0, y: 0, theta: 0 }, { x: 4, y: 0, theta: 90 }]) });
  const trajectory = getPlanner('profiledSpline').generate({ path, robot });
  const routinePose = (time) => AUTO.poseAt({ steps: [{ segIdx: 0, t0: 0, t1: trajectory.totalTimeS }], segs: [{ trajectory }] }, time);
  for (const sample of densifyRobotSamples(trajectory.samples, trajectory.samples.map(({ headingRad }) => headingRad)).samples) {
    for (const pose of [editingPoseAtTime(sample.t, trajectory.samples), routinePose(sample.t)]) {
      expect(Math.abs(wrapRadians(pose.heading - sample.headingRad)) * 180 / Math.PI).toBeLessThan(0.5);
    }
  }
});
