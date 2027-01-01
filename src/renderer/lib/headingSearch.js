import { planningWorkerTask } from './planningWorkerTask';

/** The heading search depends on camera configuration as well as the path's physical plan. */
export function headingSearchKey(documentKey, pathId, planningKey, cameras) {
  return JSON.stringify([documentKey, pathId, planningKey, cameras ?? []]);
}

/** Runs the Optimize panel's Heading search for one path. Resolves with its result, or null when there is nothing to gain. */
export function findHeadingsForTags({ path, robot, field }) {
  return planningWorkerTask({ mode: 'headingForTags', path, robot, field },
    { failed: 'The heading search could not finish. Try again.', timedOut: 'The heading search ran out of time.' });
}
