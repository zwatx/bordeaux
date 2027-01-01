import { clampWorldPoint, pointInsideField } from '../../core/math/fieldBounds';
import { connectedKeys, linkedSets, memberKey, positionGraph } from '../../core/project/linkedPositions';
import { partPointAt, placeProjectWaypoints, usesPlacement } from '../../core/project/partPlacement';
import { robotParts } from '../../core/robotParts';
import { createPathLinkId } from '../../core/project/ids';

// Project-local shared positions. Heading and tangent geometry belong to each waypoint.
  const positionChanged = (before, after) => !!before && !!after && (before.x !== after.x || before.y !== after.y);

  // Retain the existing API name for endpoint-link callers; only position is shared.
  function copyPose(target, source) {
    const next = { ...target }, dx = source.x - target.x, dy = source.y - target.y;
    next.x = source.x; next.y = source.y;
    if (next.prevC) next.prevC = { x: next.prevC.x + dx, y: next.prevC.y + dy };
    if (next.nextC) next.nextC = { x: next.nextC.x + dx, y: next.nextC.y + dy };
    return next;
  }

  function propagate(project, graph, seeds) {
    const paths = project.paths.slice(), copiedPaths = new Set(), visited = new Set();
    // Each connected set is visited once, including cycles mixing endpoint and position links.
    for (const { key, position } of seeds) {
      const queue = [key];
      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        const current = queue[cursor];
        if (visited.has(current)) continue;
        const member = graph.members.get(current); if (!member) continue;
        visited.add(current);
        const { pi, wi } = member;
        if (positionChanged(paths[pi].waypoints[wi], position)) {
          if (!copiedPaths.has(pi)) { paths[pi] = { ...paths[pi], waypoints: paths[pi].waypoints.slice() }; copiedPaths.add(pi); }
          paths[pi].waypoints[wi] = copyPose(paths[pi].waypoints[wi], position);
        }
        for (const next of graph.adjacent.get(current) || []) queue.push(next);
      }
    }
    return copiedPaths.size ? { ...project, paths } : project;
  }

  const positionComponents = (project) => linkedSets(positionGraph(project));

  function positionMembers(project, pathId, index) {
    const pi = project.paths.findIndex((path) => path.id === pathId), key = pi + ':' + index;
    const graph = positionGraph(project);
    return [...connectedKeys(graph, [key])].filter((memberKey) => memberKey !== key).map((memberKey) => {
      const member = graph.members.get(memberKey);
      return { pathId: project.paths[member.pi].id, index: member.wi };
    });
  }

  function groupOccurrences(path) {
    const groups = new Map();
    path.waypoints.forEach((waypoint, index) => {
      if (!waypoint.positionLink) return;
      const members = groups.get(waypoint.positionLink) || [];
      members.push({ waypoint, index }); groups.set(waypoint.positionLink, members);
    });
    return groups;
  }

  const apart = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) > 1e-6;
  const placedIn = (members) => members.filter(({ waypoint }) => waypoint.place);
  const withWaypoint = (project, { pi, wi }, waypoint) => ({ ...project, paths: project.paths.map((path, at) => at !== pi ? path
    : { ...path, waypoints: path.waypoints.map((item, index) => index === wi ? waypoint : item) }) });

  /** Whether an edit made another waypoint the start (0) or end (-1) of a path, rather than moving the one there. */
  function replacesEnd(before, after, end) {
    const old = before.waypoints.at(end), now = after.waypoints.at(end);
    if (!old || !now) return old !== now;
    const has = (waypoints, position, except) => waypoints.some((waypoint) => waypoint !== except && !positionChanged(waypoint, position));
    return positionChanged(old, now) && (before.waypoints.length !== after.waypoints.length || (has(before.waypoints, now, old) && has(after.waypoints, old, now)));
  }

  /**
   * The points robot parts are on at each spot a path is linked to, as [index, point]. History keeps them, because a
   * waypoint linked to one is only where the robot was at the time, which a change to the robot or a heading moves.
   */
  function linkedPartPoints(project, pathId) {
    if (!project.paths.some(usesPlacement)) return [];
    const pi = project.paths.findIndex((path) => path.id === pathId);
    return positionComponents(project).flatMap((members) => {
      const own = members.find((member) => member.pi === pi), [holder] = placedIn(members);
      return own && holder ? [[own.wi, holder.waypoint.place.point]] : [];
    });
  }

  /**
   * Carries an edit of one path to the waypoints linked to it. `points`, from linkedPartPoints when the path was last
   * like this, puts linked parts back on those points. Settling then puts every robot where its part needs it.
   */
  function sync(project, changedId, before, points = []) {
    const pi = project.paths.findIndex((path) => path.id === changedId);
    if (pi < 0 || !before) return project;
    const current = project.paths[pi], graph = positionGraph(project);
    let seeds = [];
    const add = (index, position) => seeds.push({ key: pi + ':' + index, position });
    for (const [oldIndex, newIndex] of [[0, 0], [before.waypoints.length - 1, current.waypoints.length - 1]]) {
      if (positionChanged(before.waypoints[oldIndex], current.waypoints[newIndex])) add(newIndex, current.waypoints[newIndex]);
    }
    const previousGroups = groupOccurrences(before);
    for (const [id, members] of groupOccurrences(current)) {
      const previous = previousGroups.get(id);
      if (!previous) continue;
      // Indices may shift after insertion/deletion; compare occurrences within the same group.
      // A structural count change retains the prior anchor rather than broadcasting a new copy.
      if (members.length !== previous.length) { add(members[0].index, previous[0].waypoint); continue; }
      const moved = members.find((member, index) => positionChanged(previous[index].waypoint, member.waypoint));
      if (moved) add(moved.index, moved.waypoint);
    }
    if (!project.paths.some(usesPlacement)) return seeds.length ? propagate(project, graph, seeds) : project;

    // Where a part is on a point, that point decides. Only moving a waypoint linked to it moves the point too.
    const holders = [], unchanged = (place) => before.waypoints.some((waypoint) => waypoint.place?.part === place.part && !positionChanged(waypoint.place.point, place.point));
    for (const members of linkedSets(graph)) {
      const placed = placedIn(members), [holder] = placed, keys = new Set(members.map((member) => memberKey(member.pi, member.wi)));
      if (!holder) continue;
      const restored = points.find(([index]) => keys.has(pi + ':' + index));
      const mine = seeds.filter(({ key }) => keys.has(key));
      seeds = seeds.filter(({ key }) => !keys.has(key));
      if (placed.length > 1) continue;
      if (restored) {
        // From where the robot was then, since a heading that follows a curve can have more than one answer.
        seeds.push({ key: pi + ':' + restored[0], position: current.waypoints[restored[0]] });
        holders.push({ holder, point: restored[1] });
        continue;
      }
      const moved = mine.find(({ key, position }) => key !== memberKey(holder.pi, holder.wi) && position === graph.members.get(key).waypoint
        && !(key === pi + ':0' && replacesEnd(before, current, 0)) && !(key === pi + ':' + (current.waypoints.length - 1) && replacesEnd(before, current, -1)));
      if (moved && (holder.pi !== pi || unchanged(holder.waypoint.place))) { seeds.push(moved); holders.push({ holder }); }
    }
    let next = seeds.length ? propagate(project, graph, seeds) : project;
    for (const { holder, point } of holders) next = pointAtRobot(next, holder, point);
    return next;
  }

  /** Puts a placed waypoint's point where its part is with the robot at the waypoint, or on `point`. */
  function pointAtRobot(project, { pi, wi }, point) {
    const was = project.paths[pi].waypoints[wi];
    // A part this robot doesn't have has no place on it, so its point stays as it is.
    const to = point ?? partPointAt(project.paths[pi], wi, project.robot);
    return !to || !positionChanged(was.place.point, to) ? project : withWaypoint(project, { pi, wi }, { ...was, place: { ...was.place, point: point ? to : clampWorldPoint(to) } });
  }

  /**
   * The project with every placed robot part on its point and every waypoint linked to one where that robot is. Returns
   * `project` itself when nothing moves, which is always so without a placed part.
   */
  const settle = placeProjectWaypoints;

  const memberName = (project, { pi, wi }) => (wi === 0 ? 'Start' : wi === project.paths[pi].waypoints.length - 1 ? 'End' : 'Waypoint ' + wi) + ' · ' + project.paths[pi].name;
  const partName = (project, { waypoint }) => robotParts(project.robot).find((part) => part.id === waypoint.place.part)?.name ?? 'a part this robot doesn’t have';

  /** The waypoint elsewhere that holds the robot part of the spot a waypoint is linked to: its name and the part's. */
  function linkedPart(project, pathId, index) {
    const graph = positionGraph(project), key = memberKey(project.paths.findIndex((path) => path.id === pathId), index);
    const holder = [...connectedKeys(graph, [key])].filter((member) => member !== key).map((member) => graph.members.get(member)).find(({ waypoint }) => waypoint.place);
    return holder ? { waypoint: memberName(project, holder), part: partName(project, holder) } : null;
  }

  /**
   * Why an edit can't be made, or null. `edited` is the path as the edit leaves it, before anything linked to it follows.
   * It would put a second part on a linked spot, or give a path whose end is linked to a part another end, which would
   * carry the part or the path off to somewhere nobody chose.
   */
  function partRefusal(before, edited) {
    const was = before.paths.find((path) => path.id === edited.id), now = edited;
    const next = { ...before, paths: before.paths.map((path) => path === was ? edited : path) };
    if (!was || !next.paths.some(usesPlacement)) return null;
    for (const end of [0, -1]) {
      if (!replacesEnd(was, now, end) || !(before.pathLinks || []).some((link) => (end ? link.fromPathId : link.toPathId) === edited.id)) continue;
      const pi = before.paths.indexOf(was), wi = end ? was.waypoints.length - 1 : 0, graph = positionGraph(before);
      const [holder] = placedIn([...connectedKeys(graph, [memberKey(pi, wi)])].map((key) => graph.members.get(key)));
      if (!holder || (holder.pi === pi && holder.wi === wi)) continue;
      const own = memberName(before, { pi, wi });
      return { label: 'This end is linked to a robot part', detail: own + ' is linked to ' + memberName(before, holder) + ', which puts ' + partName(before, holder) + ' on its point, so another waypoint can’t become the '
        + (end ? 'end' : 'start') + ' here. Unlink ' + own + ' first, or set ' + memberName(before, holder) + ' to Center.' };
    }
    return secondPartRefusal(before, next);
  }

  /** Why a change to the project, such as undoing one, can't be made: it would leave two parts on one linked spot. */
  function secondPartRefusal(before, next) {
    const second = (project) => positionComponents(project).map(placedIn).filter((placed) => placed.length > 1);
    const [placed] = second(next);
    if (!placed || second(before).length) return null;
    // The one that was there already, then the one this edit brings.
    const held = (member) => before.paths.find((path) => path.id === next.paths[member.pi].id)?.waypoints.some(({ place }) => place?.part === member.waypoint.place.part && !positionChanged(place.point, member.waypoint.place.point));
    const first = placed.find(held) ?? placed[0], other = placed.find((member) => member !== first);
    return { label: 'One part per linked spot', detail: memberName(next, first) + ' already puts ' + partName(next, first) + ' on its point, and ' + memberName(next, other)
      + ' is linked to it. Set ' + memberName(next, first) + ' to Center or unlink ' + memberName(next, other) + ', then try again.' };
  }

  /** Lets a copied path keep its parts: where one shares its spot, the copy's waypoints there are linked only to each other. */
  function separateCopy(path) {
    for (const members of groupOccurrences(path).values()) {
      if (!members.some(({ waypoint }) => waypoint.place)) continue;
      const id = members.length > 1 ? createPathLinkId() : null;
      for (const { waypoint } of members) if (id) waypoint.positionLink = id; else delete waypoint.positionLink;
    }
    return path;
  }

  /**
   * A project from a development build can have several parts on one linked spot. Each of them is where its own part
   * needs it, so all but the first are unlinked, along with any waypoint that isn't where the first puts the robot.
   * Nothing moves. `separated` names them, for a notice.
   */
  function separateParts(project) {
    const separated = [];
    for (;;) {
      const members = positionComponents(project).find((set) => placedIn(set).length > 1);
      if (!members) return { project, separated };
      const [first] = placedIn(members);
      const leaving = members.filter((member) => member !== first && (member.waypoint.place || apart(member.waypoint, first.waypoint)));
      for (const { pi, wi } of leaving) {
        const path = project.paths[pi], { positionLink: _link, ...alone } = path.waypoints[wi];
        separated.push(memberName(project, { pi, wi }));
        const pathLinks = (project.pathLinks || []).filter((link) => !((wi === 0 && link.toPathId === path.id) || (wi === path.waypoints.length - 1 && link.fromPathId === path.id)));
        project = { ...withWaypoint(project, { pi, wi }, alone), pathLinks };
      }
    }
  }

  function reconcile(project) {
    const graph = positionGraph(project);
    let seeds = [];
    // Existing endpoint links retain their source-first load behavior.
    (project.pathLinks || []).forEach((link) => {
      const pi = project.paths.findIndex((path) => path.id === link.fromPathId);
      if (pi < 0) return;
      const wi = project.paths[pi].waypoints.length - 1;
      if (wi >= 0) seeds.push({ key: pi + ':' + wi, position: project.paths[pi].waypoints[wi] });
    });
    for (const members of graph.groups.values()) seeds.push({ key: members[0], position: graph.members.get(members[0]).waypoint });
    // A linked spot with a robot part follows that part instead, when the project settles.
    for (const members of project.paths.some(usesPlacement) ? linkedSets(graph) : []) {
      if (placedIn(members).length) seeds = seeds.filter(({ key }) => !members.some((member) => memberKey(member.pi, member.wi) === key));
    }
    return propagate(project, graph, seeds);
  }

  /** Links a waypoint to another: the linked project, or why it can't be. The destination never moves. */
  function planLink(project, pathId, index, targetPathId, targetIndex, groupId) {
    const source = project.paths.find((path) => path.id === pathId)?.waypoints[index];
    const target = project.paths.find((path) => path.id === targetPathId)?.waypoints[targetIndex];
    if (!source || !target || (pathId === targetPathId && index === targetIndex)) return { project };
    const id = target.positionLink || source.positionLink || groupId;
    if (typeof id !== 'string' || !id.trim()) return { project };
    const sourceIndex = project.paths.findIndex((path) => path.id === pathId), targetPathIndex = project.paths.findIndex((path) => path.id === targetPathId);
    const before = positionGraph(project), sourceKey = sourceIndex + ':' + index, targetKey = targetPathIndex + ':' + targetIndex;
    const merged = connectedKeys(before, [sourceKey, targetKey]);
    const placed = placedIn([...merged].map((key) => before.members.get(key)));
    const staying = connectedKeys(before, [targetKey]), [holder] = placed, comes = holder && !staying.has(memberKey(holder.pi, holder.wi));
    if (placed.length > 1) {
      const there = placed.find(({ pi, wi }) => staying.has(memberKey(pi, wi))), here = placed.find((member) => member !== there);
      return { project, refusal: memberName(project, here) + ' puts ' + partName(project, here) + ' on its point and ' + memberName(project, there) + ' puts ' + partName(project, there)
        + ' on its own. One linked spot holds one part. Set one of them to Center first, or choose another point.' };
    }
    const paths = project.paths.map((path, pi) => {
      let changed = false;
      const waypoints = path.waypoints.map((waypoint, wi) => {
        if (!merged.has(pi + ':' + wi)) return waypoint;
        changed = true; return { ...waypoint, positionLink: id };
      });
      return changed ? { ...path, waypoints } : path;
    });
    const linked = { ...project, paths }, graph = positionGraph(linked);
    const next = propagate(linked, graph, [{ key: graph.groups.get(id)[0], position: target }]);
    const destinationMoves = (after) => [...staying].some((key) => { const { pi, wi, waypoint } = before.members.get(key); return apart(waypoint, after.paths[pi].waypoints[wi]); });
    if (!comes) {
      // Neighbors on one spot leave a heading that follows the path nothing to follow, which would swing the robot away.
      if (holder && destinationMoves(settle(next))) return { project, refusal: memberName(project, holder) + ' has ' + partName(project, holder) + ' on its point and follows its path, and this link would leave it no path to follow. Choose another point.' };
      return { project: next, part: holder && partName(project, holder) };
    }
    // The part comes along with the robot, so its point moves by as much as the robot turns and travels.
    const { place } = holder.waypoint, now = next.paths[holder.pi].waypoints[holder.wi];
    const point = partPointAt(next.paths[holder.pi], holder.wi, project.robot) ?? { x: place.point.x + now.x - holder.waypoint.x, y: place.point.y + now.y - holder.waypoint.y };
    const arrived = settle(pointAtRobot(next, holder, point));
    if (pointInsideField(point) && !destinationMoves(arrived)) return { project: arrived, point, part: partName(project, holder) };
    return { project, refusal: 'With the robot there, ' + partName(project, holder) + ' would be off the field. Choose another point, or set ' + memberName(project, holder) + ' to Center first.' };
  }
  const linkPosition = (...link) => planLink(...link).project;
  /** What linking does: why it can't be (`refusal`), the robot `part` on the linked spot, and the `point` that part moves to when it comes along. */
  const linkOutcome = (project, pathId, index, targetPathId, targetIndex) => { const { refusal, part, point } = planLink(project, pathId, index, targetPathId, targetIndex, 'preview'); return { refusal, part, point }; };

  function unlinkPosition(project, pathId, index) {
    const pi = project.paths.findIndex((path) => path.id === pathId), waypoint = project.paths[pi]?.waypoints[index];
    if (!waypoint) return project;
    const pathLinks = (project.pathLinks || []).filter((link) => !((index === 0 && link.toPathId === pathId) || (index === project.paths[pi].waypoints.length - 1 && link.fromPathId === pathId)));
    if (!waypoint.positionLink && pathLinks.length === (project.pathLinks || []).length) return project;
    const paths = project.paths.slice();
    if (waypoint.positionLink) {
      const next = { ...waypoint }; delete next.positionLink;
      const waypoints = paths[pi].waypoints.slice(); waypoints[index] = next;
      paths[pi] = { ...paths[pi], waypoints };
    }
    return { ...project, paths, pathLinks };
  }

// Resolve names through a shared position without copying names into each member.
function waypointName(project, path, index) {
  const waypoint = path?.waypoints?.[index];
  if (waypoint?.positionName) return waypoint.positionName;
  if (project && waypoint?.positionLink) {
    for (const candidate of project.paths || []) {
      const named = candidate.waypoints.find((point) => point.positionLink === waypoint.positionLink && point.positionName);
      if (named) return named.positionName;
    }
  }
  return index === 0 ? 'Start' : index === (path?.waypoints?.length || 0) - 1 ? 'End' : 'Waypoint ' + index;
}

// One choice per connected position, including unnamed points and legacy endpoint links. `withMembers` adds every
// waypoint at that position, from the same traversal, for callers that list each path's own points.
function linkChoices(project, pathId, index, { withMembers = false } = {}) {
  const pi = project.paths.findIndex((path) => path.id === pathId), graph = positionGraph(project);
  const selected = pi + ':' + index;
  if (!graph.members.has(selected)) return [];
  const visited = connectedKeys(graph, [selected]), choices = [];
  for (const key of graph.members.keys()) {
    if (visited.has(key)) continue;
    const component = connectedKeys(graph, [key]);
    component.forEach((member) => visited.add(member));
    const members = [...component].map((member) => graph.members.get(member)).sort((a, b) => a.pi - b.pi || a.wi - b.wi);
    const representative = members.find((member) => member.pi !== pi);
    if (!representative) continue;
    const path = project.paths[representative.pi], at = representative.wi;
    const position = at === 0 ? 'Start' : at === path.waypoints.length - 1 ? 'End' : 'Waypoint ' + at;
    const named = members.find((member) => member.waypoint.positionName);
    const paths = [...new Set(members.map((member) => member.pi))];
    choices.push({ value: path.id + ':' + at, pathId: path.id, index: at,
      label: named ? named.waypoint.positionName : path.name + ' · ' + position,
      meta: paths.length > 1 ? paths.length + ' paths' : named ? path.name + ' · ' + position : '',
      searchText: paths.map((member) => project.paths[member].name).join(' '),
      ...(withMembers ? { members: members.map((member) => ({ pathId: project.paths[member.pi].id, index: member.wi })) } : {}) });
  }
  const order = new Map(project.paths.map((path, at) => [path.id, at]));
  return choices.sort((a, b) => order.get(a.pathId) - order.get(b.pathId) || a.index - b.index);
}

// linkPosition has already merged endpoint-connected members under this group id.
function nameNewSharedPoint(project, pathId, index) {
  const pi = project.paths.findIndex((path) => path.id === pathId), waypoint = project.paths[pi]?.waypoints[index];
  if (!waypoint?.positionLink) return project;
  const points = project.paths.flatMap((path) => path.waypoints);
  if (points.some((point) => point.positionLink === waypoint.positionLink && point.positionName)) return project;
  const names = new Set(points.filter((point) => typeof point.positionName === 'string').map((point) => point.positionName.trim().toLowerCase()));
  let number = 1;
  while (names.has('shared point ' + number)) number += 1;
  const paths = project.paths.slice(), waypoints = paths[pi].waypoints.slice();
  waypoints[index] = { ...waypoint, positionName: 'Shared point ' + number };
  paths[pi] = { ...paths[pi], waypoints };
  return { ...project, paths };
}

export const PathLinks = { copyPose, sync, settle, reconcile, linkPosition, linkOutcome, linkedPart, linkedPartPoints, partRefusal, secondPartRefusal, separateCopy, separateParts, unlinkPosition, positionMembers, positionComponents, waypointName, linkChoices, nameNewSharedPoint };
