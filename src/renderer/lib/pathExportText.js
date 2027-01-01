import { AUTO } from './routineModel';
import { plainProblem } from '../components/planProblems';

const listed = (items) => items.length < 3 ? items.join(' and ') : items.slice(0, -1).join(', ') + ' and ' + items.at(-1);
const plural = (count, noun) => count + ' ' + noun + (count === 1 ? '' : 's');

export const collisionsOf = (issues) => (issues || []).filter((issue) => issue.code === 'field-collision');
/** What a path runs into, as a list: "blue HUB and field wall". */
export const obstacleNames = (issues) => listed([...new Set(collisionsOf(issues).map((issue) => issue.obstacle || 'field'))]);
/** What a path does, to follow its name: "hits the blue HUB and field wall", "doesn’t fit under the blue TRENCH". */
export function collisionFact(issues) {
  const hits = collisionsOf(issues).filter((issue) => !issue.tooTall);
  return listed([hits.length && 'hits the ' + obstacleNames(hits),
    ...collisionsOf(issues).filter((issue) => issue.tooTall).map((issue) => issue.message.replace(/^Robot /, ''))].filter(Boolean));
}

/** A warning on each routine step whose path hits something. `times` is the library's path times, which carry what each path hits. */
export function routineCollisionIssues(routine, times) {
  const issues = [];
  AUTO.walk(routine?.nodes, (node) => {
    const hits = node.type === 'path' ? times?.[node.ref]?.collisions : null;
    if (hits?.length) issues.push({ nodeId: node.id, code: 'path-collision', severity: 'warning', message: 'Path ' + collisionFact(hits) });
  });
  return issues;
}

/**
 * What Save says about its path files, or null when every path exported clear of the field:
 * `{ leftOut, fact, label, detail, pathId }`. `pathId` is the first path to look at; `fact` is the label without names.
 */
export function pathExportNotice(report) {
  if (report?.leftOut?.length) {
    const { total, exported, leftOut, kept, collisions = [], replaced = [] } = report;
    const sentences = leftOut.flatMap(({ name, issue, reason, routines }) => [
      name + ' was left out: ' + (issue ? plainProblem(issue).text : reason).replace(/\.$/, '') + '.',
      routines.length > 0 && listed(routines) + (routines.length === 1 ? ' uses it and can’t be exported' : ' use it and can’t be exported') + ' until it’s fixed.']);
    const fact = exported ? exported + ' of ' + total + ' paths exported' : 'No paths exported';
    return { leftOut: leftOut.length, pathId: leftOut[0].id, fact,
      label: exported ? (leftOut.length === 1 ? leftOut[0].name : leftOut.length + ' paths') + ' left out. ' + fact : fact,
      detail: [...sentences, ...collisions.map((path) => path.name + ' was exported, but ' + collisionFact(path.issues) + '.'),
        ...replaced.map(({ file, name }) => file.replace(/^Paths\//, '') + ' was the last good file of ' + name + ' and now holds the path with that name.'),
        kept.length > 0 && 'Kept from an earlier save, so possibly out of date: ' + kept.map((file) => file.replace(/^Paths\//, '')).join(', ') + '.',
        !exported && 'Path files from earlier saves weren’t changed.'].filter(Boolean).join(' ') };
  }
  const hits = report?.collisions;
  if (!hits?.length) return null;
  return { leftOut: 0, pathId: hits[0].id, label: hits.length === 1 ? 'Saved. ' + hits[0].name + ' ' + collisionFact(hits[0].issues) : 'Saved. ' + plural(hits.length, 'path') + ' hit the field',
    detail: hits.map((path) => path.name + ' ' + collisionFact(path.issues) + '.').join(' ') + ' The files were exported, but the robot will drive into the field.' };
}
