import { planningWorkerTask } from './planningWorkerTask';

/** Finds what "Slow here" can do about one problem on a path; see `SlowHereResult`. */
export function checkSlowHere({ path, robot, field, issue }) {
  return planningWorkerTask({ mode: 'slowHere', path, robot, field, issue },
    { failed: 'The slow zone could not be checked.', timedOut: 'Checking the slow zone ran out of time.' });
}
