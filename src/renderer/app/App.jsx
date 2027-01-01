import { createLibraryDurations } from "../lib/libraryDurations";
import { DeletionNotice } from "../components/DeletionNotice";
import { FieldStatus } from "../components/FieldStatus";
import { PathFlipDialog, RoutineFlipDialog } from "../components/PathFlipDialog";
import { copyPathsForFlip, flipRoutine, routineFlipSummary } from "../lib/routineFlip";
import * as React from "react";
import { flushSync } from "react-dom";
import { FinalPlanning } from "../assets/final-planning";
import { isPlaybackSpace, trackFocusModality } from "../lib/shortcuts";
import { keyCommand } from "../lib/keyBindings";
import { PathEdit } from "../assets/path-edit";
import { PathPreview } from "../assets/path-preview";
import { editingGeometry, liveEditingPreview, projectEditingTiming } from "../assets/editing-planning";
import { headingForTagsBlocker } from "../../core/planners/headingForTagsBlocker";
import { findHeadingsForTags, headingSearchKey } from "../lib/headingSearch";
import { checkSlowHere } from "../lib/slowHere";
import { plainProblem } from "../components/planProblems";
import { appDefaultLimit } from "../../core/project/pathLimits";
import { FIELD_TAGS } from "../lib/tagCoverage";
import { PathOptimization } from "../assets/path-optimization";
import { OptimizationPanel } from "../components/OptimizationPanel";
import { pathPlanningKey } from "../../core/planners/planningKey";
import { applyRoute, settleOptimizerWaypoints } from "../../core/planners/routeGeometry";
import { durationResult, trajectoryEnds } from "../lib/finalPlanningResult";
import { editablePath } from "../lib/editablePath";
import { createAgentSessionSync } from "../lib/agentSessionSync";
import { ContextInspector, commandArguments } from "../components/ContextInspector";
import { FIELD_DIMS, FIT_VIEW, FieldView } from "../components/FieldView";
import { Panels } from "../components/Panels";
import { ProjectChip, firstFact, shortFact } from "../components/ProjectChip";
import { DepartureHint, ProjectDeparture, ProjectPending, ProjectsDialog } from "../components/ProjectsDialog";
import { checkpointMatch, createCheckpointChannel, createPersistenceQueue, departureCopy, lifecycleApi, readOfferedRecoveries, recoveryAfterListing, recoveryOutcome, reloadFromDisk, reloadRecovery,
  rememberOfferedRecoveries, sameContext, sameDocument, showProjectSource, sourceChangeOf, sourceFact, unofferedRecoveries } from "../lib/projectLifecycle";
import { useProjectDeparture } from "../hooks/useProjectDeparture";
import { AppUpdateDialog } from "../components/AppUpdateDialog";
import { useAppUpdates } from "../components/useAppUpdates";
import { RobotPage } from "../components/RobotPage";
import { FOLLOWABLE_LIMITS, setFollowAllRobotMax, setFollowRobotMax } from "../../core/robotLimits";
import { AppSettings } from "../components/AppSettings";
import { DiagnosticBundleDialog } from "../components/DiagnosticBundleDialog";
import { LibraryRail, referencingRoutines } from "../components/EditorLibrary";
import { RobotPushDialog, useRobotPushController } from "../components/RobotPushDialog";
import { RobotPullDialog, useRobotPull } from "../components/RobotPullDialog";
import { RoutineTransport, SlotInspector, StepInspector } from "../components/RoutineInspector";
import { RoutinePanel } from "../components/RoutinePanel";
import { RoutineViewTools, RoutineWorkspace } from "../components/RoutineWorkspace";
import { BandDivider } from "../components/BandDivider";
import { UI } from "../components/ui";
import { PM } from "../lib/pathMath";
import { agentProposalMatchesPublishedContext } from "../lib/agentProposalContext";
import { PathLinks } from "../lib/pathLinks";
import { PointLinksDialog } from '../components/PointLinksDialog';
import {
  PROJECT_SCOPE, ROUTINE_SCOPE, applyProjectEntry, captureProjectChange, captureRobotChange, createUndoHistory, deleteFolder, DROP_UNDO, linkedPathIds, robotChangeRefusal,
  pathScope, undoScopes, withLibraryFields,
} from "../lib/undoHistory";
import { AUTO } from "../lib/routineModel";
import { collisionFact, collisionsOf, pathExportNotice, routineCollisionIssues } from "../lib/pathExportText";
import { routinePathIds } from "../../core/routineChildren";
import { captureArrangement, moveFolder, movePaths } from "../lib/libraryOrder";
import { focusIfAvailable } from "../lib/focusReturn";
import { withRefreshFailure } from "../lib/commandIndex";
import { clearCommandPick, commandPickRequest, retireCommandPick } from "../lib/commandPick";
import { commitFocusedDraft, enqueuePersistenceAfterPreflight, flushFocusedProjectDraft, hasProjectInputDraft, noteProjectDraftInput, projectFolderName, projectPersistenceStayedCurrent } from "../lib/draftPersistence";
import { choosingRobotCode, keepRobotCode, reconcileSavedRobotLink, robotLinkNotice, withRobotLink } from "../lib/projectRobotLink";
import { deployTargetEndpoint } from "../lib/systemcoreDeployTarget";
import { UnitPrefs } from "../lib/unitPreferences";
import {
  createMarkerId as markerId,
  createPathId as pathId,
  createPathLinkId as pathLinkId,
  createRoutineId as routineId,
} from "../../core/project/ids";
import { normalizeProject as normalizeProjectData } from "../../core/project/normalize";
import { countPartUses, placeWaypoints, setWaypointPart, waypointPoint } from "../../core/project/partPlacement";
import { promoteRoutineProjectSchema } from "../../core/project/routineSchema";
import { addRobot, asSelectedRobot, duplicateRobot, duplicateRobotProblem, projectRobots, removeRobot, renameRobot, replaceRobotDetails, robotDetailsOf, selectRobot, selectedRobotId, setRobotConnection } from "../../core/project/robots";
import { robotValueSchemasEqual } from "../../core/robotValueSchema";
import { markerInvocations } from "../../core/markerCommands";
import { blankPath, buildWaypoints as buildWps, clampWorldPoint as clampWorld, clone, createStarterProject } from "../../core/project/defaults";
import { blankProject, blankRoutine, routineState, uniqueItemName, withRoutineState } from "../lib/editorProject";
import { alignWaypointHandles, duplicateWaypoint, facingOffsetDeg, moveWaypointTo, removeWaypoint, remapWaypointRanges, reorderWaypoint, setTangentDirection, setWaypointFacing, reversePath as reversePathDraft } from "../lib/pathEditing";
import { draggedLookAt, endFacingDeg, keepLookAt, lookAtPath, moveLookAt, nearestHub, pathLookAt, pickedLookAt, setPathFacing } from "../lib/pathLookAt";
import { createPlaybackStore } from "../lib/playbackStore";
import { createPathHoverStore } from "../lib/pathHoverStore";
import { useRoutinePlanning } from "../hooks/useRoutinePlanning";
import { useEditingPlanning } from "../hooks/useEditingPlanning";
import { useOptimizerComparison } from "../hooks/useOptimizerComparison";
import { usePushSelection } from "../hooks/usePushSelection";
import { PushControl } from "../components/PushControl";
import { PathPanel } from "../components/PathPanel";
import { PathTimeline, PathHoverReadout } from "../components/PathTimeline";
import { buildTimeline, tAtF } from "../components/pathTimelineModel";

  const { useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore } = React;
  // The SystemCore web editor runs on the robot it pushes to. Host capabilities are fixed for the renderer's lifetime.
  const SERVED_BY_ROBOT = typeof window !== 'undefined' && window.bordeauxAPI?.robotDeliveryCapabilities?.servedByRobot === true;
  const h = React.createElement;
  const { IMG_W, IMG_H } = FIELD_DIMS;
  const PERSEG = 56;
  function operationErrorMessage(error) {
    const message = error && error.message ? error.message : String(error);
    return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  }
  const countOf = (count, noun) => count + ' ' + noun + (count === 1 ? '' : 's');
  /** A project as the app uses it. `separated` names waypoints unlinked because their linked spot had several robot parts. */
  function openProject(raw) {
    const { project, separated } = PathLinks.separateParts(normalizeProjectData(raw));
    return { project: PathLinks.settle(PathLinks.reconcile(project)), separated };
  }
  function duplicatePathForLibrary(source, name) {
    const duplicate = clone(source);
    duplicate.id = pathId();
    duplicate.name = name;
    duplicate.markers = duplicate.markers.map((marker) => ({ ...marker, id: markerId() }));
    return PathLinks.separateCopy(duplicate);
  }
  function currentPathLength(derivation) {
    const length = derivation?.current ? derivation.value?.sample?.length : null;
    return Number.isFinite(length) ? length : null;
  }

  function selectedAgentProposalPreview(snapshot, candidate, request, plannerId) {
    if (snapshot.status !== 'ready' || !candidate?.path || snapshot.key !== request
      || snapshot.path !== candidate.path || snapshot.value?.planner !== plannerId) return [];
    return [{ id: candidate.id, label: candidate.label, selected: true, valid: candidate.valid !== false, derived: snapshot.value }];
  }

  function agentProposalPreviewResult(snapshot, candidate, request, plannerId) {
    const previews = selectedAgentProposalPreview(snapshot, candidate, request, plannerId);
    const failed = Boolean(snapshot.status === 'error' && candidate?.path
      && snapshot.errorKey === request && snapshot.errorPath === candidate.path);
    return { previews, ready: previews.length === 1, pending: Boolean(candidate?.path) && previews.length === 0 && !failed, error: failed ? snapshot.error : null };
  }

  function canApplyAgentProposalCandidate(proposal, candidate, preview) {
    if (!proposal || proposal.status !== 'ready') return false;
    if (proposal.operation === 'configureRobot') return true;
    return Boolean(candidate?.path && candidate.valid !== false && preview.ready);
  }

  function requestWaypointPreview(previewer, request, robot, plannerId) {
    return previewer.request({ key: request, path: request.doc, robot, plannerId, quality: 'final' });
  }

  function waypointPreviewResult(snapshot, request) {
    if (!request) return null;
    const value = snapshot.status === 'ready' && snapshot.key === request && snapshot.path === request.doc ? snapshot.value : null;
    const failed = snapshot.errorKey === request && snapshot.errorPath === request.doc;
    return { ...request, derived: value || null, error: failed ? snapshot.error : null, pending: !value && !failed };
  }

  // Field selection is near-white: "what you're touching" without competing with alliance colors or the speed ramp.
  const ACCENT = 'oklch(0.95 0.004 106)';

  const NO_COLLISIONS = [];
  const PENDING_PATH_PREVIEW = {
    sample: { pts: [], length: 0 },
    prof: { totalTime: 0 },
    metrics: { head: [] },
    anchors: [],
    checks: [],
    wpFrac: [],
    wpIdx: [],
    effRanges: [],
    mode: 'swerve',
    rev: false,
  };

  // Editor tools by the key command that selects them (see src/core/keyBindings.ts).
  const TOOL_FOR_COMMAND = { 'tool.select': 'select', 'tool.waypoint': 'waypoint', 'tool.rotation': 'rotation', 'tool.command': 'marker', 'tool.zone': 'range', 'tool.lookAt': 'lookAt' };
  const FIT = FIT_VIEW;

  const lookAtReplacedLabel = ({ turns }) => 'Whole path now looks at the point'
    + (turns ? ', ' + (turns === 1 ? '1 turn' : turns + ' turns') + ' in place removed' : '');
  function lookAtReplacedText({ segments, turns }) {
    return [segments && (segments === 1 ? '1 segment had its own facing.' : segments + ' segments had their own facing.'),
      turns && (turns === 1 ? '1 turn in place was removed, because it would turn the robot away from the point.' : turns + ' turns in place were removed, because they would turn the robot away from the point.'),
      'Undo brings ' + (segments + turns === 1 ? 'it' : 'them') + ' back.'].filter(Boolean).join(' ');
  }

  const usePlayback = (store) => useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  /** One primitive derived from the playback clock; the caller re-renders only when that value changes, not every frame. */
  const usePlaybackValue = (store, pick) => {
    const read = () => pick(store.getSnapshot());
    return useSyncExternalStore(store.subscribe, read, read);
  };
  /**
   * What the editor shows for the active path: a live draft preview while a pointer edit runs, the
   * finished draft until its committed derivation arrives, else the committed derivation. The field
   * and the band share one previewer; only the field requests, so a drag costs one preview job.
   * A draft the worker has solved shows exactly its release value; until then the live draft geometry
   * is timed by the newest solved trace, so the edited point follows the pointer.
   */
  function useEditPreview({ editStore, previewer, doc, derived, derivedPath, robot, field, plannerId, request, timingPending }) {
    const draft = useSyncExternalStore(editStore.subscribe, editStore.getSnapshot, editStore.getSnapshot);
    const editBase = useRef(null);
    const timed = useRef(null);
    if (!timingPending) timed.current = derived.prof?.totalTime > 0 ? { path: derivedPath || doc, value: derived } : null;
    if (timed.current?.path.id !== doc.id) timed.current = null;
    const [preview, setPreview] = useState(() => previewer.getSnapshot());
    useEffect(() => previewer.subscribe(() => setPreview(previewer.getSnapshot())), [previewer]);
    useEffect(() => {
      if (request && draft) previewer.request({ key: draft.id, path: draft, robot, field, plannerId, quality: 'interactive' });
    }, [previewer, request, draft, robot, field, plannerId]);
    if (draft && !editBase.current) editBase.current = doc;
    const finished = !draft && editStore.getLastResolution() === 'finish';
    // A finished edit keeps its own solved preview until the committed path's timing arrives. The derivation names
    // the new path before its timing is ready, and the pre-edit timing would flash the old curve on release.
    const committedTimingReady = derivedPath === doc && !timingPending;
    const bridgeFinishedEdit = finished && editBase.current && (editBase.current === doc || !committedTimingReady);
    if (!draft && (!finished || (committedTimingReady && editBase.current !== doc))) editBase.current = null;
    const solved = preview.value?.derived;
    const target = draft || (bridgeFinishedEdit || timingPending ? doc : null);
    // Before this edit's first solve, the committed release timing seeds the live geometry.
    const source = (draft || bridgeFinishedEdit) && solved?.planner === plannerId && preview.path?.id === target.id ? { path: preview.path, value: solved }
      : draft && derived?.prof?.totalTime > 0 ? { path: derivedPath || doc, value: derived } : timingPending ? timed.current : null;
    const sourcePath = source?.path, sourceValue = source?.value;
    const value = useMemo(() => target && sourceValue ? liveEditingPreview(target, robot, sourcePath, sourceValue) : null,
      [target, robot, sourcePath, sourceValue]);
    const displayed = value ? { path: target, value } : { path: derivedPath || doc, value: derived };
    return { draft, displayed, interactionReady: displayed.path === (draft || doc) };
  }
  function EditablePlaybackField({ store, fieldDoc, ...props }) {
    const playback = usePlayback(store);
    return h(FieldView, { ...props, doc: fieldDoc, playTime: playback.time });
  }
  /** One displayed result owns the field, timeline and transient problem selection. */
  function PathWorkspace({ rootRef, children, editStore, previewer, doc, derived, derivedPath, robot, field, plannerId, actions, sel, playbackStore,
    issues = [], timingPending = false, stale = false, flushDraft, metric, problemRequest = null }) {
    const { draft, displayed, interactionReady } = useEditPreview({ editStore, previewer, doc, derived, derivedPath, robot, field, plannerId, request: true, timingPending });
    // Authored values follow the live draft; timing follows what the field shows for it.
    const source = draft || doc;
    const value = displayed.value || derived;
    const coverageCameras = metric === 'tags' ? robot.cameras : undefined;
    const fresh = useMemo(() => buildTimeline(value, coverageCameras), [value, coverageCameras]);
    // While a change is re-timed, the last timing and problems for this path stay drawn, dimmed. They are
    // display only: status, durations and push never read them. Another path never inherits them, and a
    // failed timing job shows no timing rather than an older one.
    const held = useRef({ id: null, tl: null, issues: [] });
    if (held.current.id !== doc.id) held.current = { id: doc.id, tl: null, issues: [] };
    if (!fresh.empty) held.current = { ...held.current, id: doc.id, tl: fresh };
    if (!timingPending) held.current = { ...held.current, id: doc.id, issues };
    const keepTiming = fresh.empty && timingPending && held.current.id === doc.id && held.current.tl;
    const tl = keepTiming ? held.current.tl : fresh;
    // One clock follows the same timing as the field and timeline, including pending edit previews.
    useEffect(() => playbackStore.setTotal(tl.empty ? 0 : tl.total), [playbackStore, tl.empty, tl.total]);
    const hoverStore = useMemo(() => createPathHoverStore(), []);
    const hoverPresses = useRef(new Set());
    const hoverContext = useMemo(() => ({
      eligible: !draft && !timingPending && !stale && !keepTiming && interactionReady
        && displayed.path === doc && displayed.value === derived && tl === fresh && !tl.empty
        && value.sample?.pts?.length > 1 && Number.isFinite(tl.total) && tl.total > 0,
      total: tl.total,
      ready: () => hoverPresses.current.size === 0 && !document.querySelector('dialog:modal, [role="dialog"][aria-modal="true"]'),
    }), [draft, timingPending, stale, keepTiming, interactionReady, displayed.path, displayed.value, doc, derived, tl, fresh, value]);
    React.useLayoutEffect(() => {
      hoverStore.activate(hoverContext);
      return () => hoverStore.deactivate(hoverContext);
    }, [hoverStore, hoverContext]);
    React.useLayoutEffect(() => {
      const release = event => { hoverPresses.current.delete(event.pointerId); };
      const blur = () => { hoverPresses.current.clear(); hoverStore.clear(); };
      const modalSelector = 'dialog:modal, [role="dialog"][aria-modal="true"]';
      const containsModal = node => node.matches?.(modalSelector) || node.querySelector?.(modalSelector);
      const observer = new MutationObserver(records => {
        // Also retire a modal opened and closed in the same task before this observer runs.
        if (document.querySelector(modalSelector)
          || records.some(record => record.attributeName === 'open' && record.oldValue !== null
            || record.attributeName === 'aria-modal' && record.oldValue === 'true'
            || record.type === 'childList' && [...record.addedNodes, ...record.removedNodes].some(containsModal))) hoverStore.clear();
      });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['open', 'aria-modal', 'role'] });
      window.addEventListener('pointerup', release, true);
      window.addEventListener('pointercancel', release, true);
      window.addEventListener('lostpointercapture', release, true);
      window.addEventListener('blur', blur);
      return () => {
        observer.disconnect(); blur();
        window.removeEventListener('pointerup', release, true);
        window.removeEventListener('pointercancel', release, true);
        window.removeEventListener('lostpointercapture', release, true);
        window.removeEventListener('blur', blur);
      };
    }, [hoverStore]);
    const shownIssues = timingPending && held.current.id === doc.id ? held.current.issues : issues;
    const issuesStale = timingPending && shownIssues.length > 0;
    const [issueSelection, setIssueSelection] = useState(null);
    // A new result can put another problem at the same index, even with the same code.
    const issueIndex = !sel.kind && issueSelection?.[0] === shownIssues ? issueSelection[1] : null;
    // The workspace remounts for another path/project. Clear replaced lists permanently, including comparisons.
    useEffect(() => {
      setIssueSelection(choice => sel.kind || choice?.[0] !== shownIssues ? null : choice);
    }, [shownIssues, sel.kind, sel.idx]);
    useEffect(() => {
      if (issueIndex == null) return undefined;
      const onKey = (event) => { if (event.key === 'Escape' && !event.defaultPrevented) setIssueSelection(null); };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [issueIndex]);
    const issue = shownIssues[issueIndex] || null;
    const problemContext = useRef(null);
    problemContext.current = { issues: shownIssues, tl, timed: !timingPending && !draft && interactionReady && !stale };
    const inspectIssues = () => flushDraft() && problemContext.current.issues === shownIssues;
    const selectIssue = (index) => {
      if (!shownIssues[index] || !inspectIssues()) return false;
      // A focused draft can commit synchronously; never select or seek a list it just replaced.
      const current = problemContext.current;
      if (current.issues !== shownIssues) return false;
      actions.select(null, -1);
      setIssueSelection([shownIssues, index]);
      if (current.timed && !current.tl.empty) playbackStore.seek(tAtF(current.tl, shownIssues[index].f0));
      return true;
    };
    // "Show path" from a save, export or routine warning opens the path's problem once its own timing has arrived.
    useEffect(() => {
      if (!problemRequest || timingPending) return;
      problemRequest.done();
      const index = shownIssues.findIndex((item) => item.severity === 'error');
      if (shownIssues.length) selectIssue(index < 0 ? Math.max(0, shownIssues.findIndex((item) => item.code === 'field-collision')) : index);
    }, [problemRequest, timingPending, shownIssues]);
    // "Slow here" is offered only after the planner confirms a zone that clears the selected problem. Any change to the
    // path's plan brings a new list, which ends the selection and its check.
    const [slowCheck, setSlowCheck] = useState(null);
    const checkable = issue && !timingPending && !draft && !stale && plainProblem(issue).fixable ? issue : null;
    useEffect(() => {
      if (!checkable) return undefined;
      const job = checkSlowHere({ path: doc, robot, field, issue: checkable });
      job.then((result) => setSlowCheck({ issue: checkable, result }), () => setSlowCheck({ issue: checkable, result: null }));
      return () => job.cancel();
    }, [checkable]);
    const slowHere = !checkable ? null : slowCheck?.issue === checkable ? slowCheck.result : { checking: true };
    // It adds an ordinary zone the person can edit or undo; nothing is repaired silently.
    const fixIssue = () => {
      if (!slowHere?.zone || !inspectIssues() || !problemContext.current.timed) return;
      setIssueSelection(null);
      actions.addSlowZone(slowHere.zone.f0, slowHere.zone.f1, slowHere.zone.maxVel);
    };
    const problems = { issues: shownIssues, stale: issuesStale, selected: issueIndex, issue,
      onInspect: () => { if (!inspectIssues()) return false; hoverStore.clear(); return true; },
      onSelect: selectIssue, onClear: () => setIssueSelection(null), onFix: fixIssue, slowHere, live: Boolean(draft) };
    return h('div', { ref: rootRef, className: 'workcol', onPointerDownCapture: event => {
      hoverPresses.current.add(event.pointerId); hoverStore.clear();
    } }, children({ doc: source, fieldDoc: displayed.path, derived: value, tl, interactionReady, problems,
      hoverStore, hoverContext, timingHeld: Boolean(keepTiming) }));
  }
  /** Under the field: the selection's properties beside the speed, time and command timeline. */
  function PathBand({ doc, derived, tl, problems, robot, actions, edit, timingHeld, ...props }) {
    const c = doc.constraints, ceilings = PM.limitCeilings(robot, doc);
    const shownC = PM.shownConstraints ? PM.shownConstraints(c, robot, doc) : c;
    const availableMax = FOLLOWABLE_LIMITS.filter((key) => Number.isFinite(ceilings[key]));
    const followed = c.followRobotMax || [];
    const followedCount = availableMax.filter((key) => followed.includes(key)).length;
    const allAtMax = availableMax.length >= 2 && followedCount === availableMax.length;
    const someAtMax = followedCount > 0 && !allAtMax;
    const robotName = actions.followFor?.('maxVel')?.robotName;
    const owner = robotName ? robotName + '\u2019s' : 'your robot\u2019s';
    // The boxes hold what the user typed (or the robot's safer default while untouched). Planning uses the lower of that and the robot's limit, which the mark states.
    const limits = h('div', { className: 'pt-limits', key: doc.id },
      h(UI.Num, { label: 'Speed', value: shownC.maxVel, unit: 'm/s', min: 0.1, max: PM.MAX_SPEED_LIMIT, ceiling: ceilings.maxVel, appDefault: appDefaultLimit(c, 'maxVel'), ceilingName: 'speed', follow: actions.followFor?.('maxVel'), onChange: (v) => actions.setConstraint({ maxVel: v }) }),
      h(UI.Num, { label: 'Acceleration', value: shownC.maxAccel, unit: 'm/s²', min: 0.1, max: PM.MAX_ACCEL_LIMIT, ceiling: Math.min(ceilings.maxAccel ?? Infinity, ceilings.maxDecel ?? Infinity), appDefault: appDefaultLimit(c, 'maxAccel'), ceilingName: 'acceleration', follow: actions.followFor?.('maxAccel'),
        onChange: (v) => actions.setConstraint({ maxAccel: v, maxDecel: v }) }),
      actions.setFollowAllMax && availableMax.length >= 2 && h('button', {
        type: 'button',
        className: 'num-follow max-all',
        'aria-pressed': allAtMax ? true : someAtMax ? 'mixed' : false,
        'aria-label': 'Max all: use ' + owner + ' full limits',
        title: allAtMax
          ? 'Go back to this path\u2019s own limits'
          : someAtMax
            ? 'Some limits are at ' + owner + ' max. Click to use all of ' + owner + ' full speed, acceleration, cornering and turning limits.'
            : 'Use ' + owner + ' full speed, acceleration, cornering and turning limits. Turn it off to get this path\u2019s numbers back.',
        onPointerDown: (event) => event.preventDefault(),
        onClick: () => actions.setFollowAllMax(!allAtMax),
      }, 'Max all'));
    return h('section', { className: 'path-band', 'aria-label': 'Path details' },
      h(PathPanel, { ...props, stale: props.stale || timingHeld, doc, derived, tl, robot, actions, problems, issue: problems.issue, issueStale: problems.stale,
        slowHere: problems.slowHere, onFixIssue: problems.onFix, onClearIssue: problems.onClear }),
      h(PathTimeline, { doc, derived, tl, robot, sel: props.sel, select: actions.select, edit, actions, playbackStore: props.playbackStore,
        catalog: props.robotProject?.catalog, metric: props.metric, stale: props.stale || timingHeld, header: limits,
        hoverStore: props.hoverStore, hoverContext: props.hoverContext, issues: problems.issues, issuesStale: problems.stale, selectedIssue: problems.selected,
        inspectorOpen: props.moreOpen }));
  }
  // Fit the path summary, its 32px shared action button, and bottom breathing room.
  const BAND_MIN = 252;
  /** The band height that fits the whole field above it at the current width. */
  function balancedBand(size) {
    if (!size) return 280;
    const field = size.w * (FIT.h / FIT.w) + 12;
    return Math.round(Math.max(BAND_MIN, Math.min(size.h * 0.6, size.h - field)));
  }
  /**
   * The run sheet re-renders only when playback starts or stops or the playing step changes. Each read is a primitive, so
   * frames inside one step return the same snapshot.
   */
  function RoutinePanelPlayback({ store, run, ...props }) {
    const running = usePlaybackValue(store, ({ playing, time }) => playing || time > 0.001);
    const activeIdx = usePlaybackValue(store, ({ playing, time }) => run.steps.length && (playing || time > 0) ? AUTO.stepAt(run, time) : -1);
    return h(RoutinePanel, { ...props, run, running, activeIdx });
  }
  /** Keeps the previous overlay while every segment's display state is unchanged. */
  function stableRoutineOverlay(previous, next) {
    const same = previous && previous.length === next.length && next.every((segment, index) => {
      const before = previous[index];
      return before.nodeId === segment.nodeId && before.occurrenceId === segment.occurrenceId && before.pts === segment.pts && before.state === segment.state
        && before.kind === segment.kind && before.label === segment.label && before.step === segment.step;
    });
    return same ? previous : next;
  }
  function RoutineFieldPlayback({ store, run, selectedId, robot, ...props }) {
    const playback = usePlayback(store), running = playback.playing || playback.time > 0.001;
    // Playback moves the robot every frame; route layers change only with step state.
    const overlayRef = useRef(null);
    const overlay = overlayRef.current = stableRoutineOverlay(overlayRef.current, AUTO.fieldOverlay(run, { time: playback.time, running, playing: playback.playing, selectedId }));
    const viewingReference = !playback.playing && run.referencePaths?.has(selectedId);
    const pose = viewingReference ? null : AUTO.poseAt(run, playback.time, robot);
    const jumps = useMemo(() => (run.issues || []).filter((issue) => issue.code === 'reference-discontinuity'), [run]);
    return h(FieldView, { ...props, robot, playTime: 0, routine: overlay, routinePose: pose, routineJumps: jumps });
  }
  function RoutineTransportPlayback({ store, run, routine, selectedId, tools }) {
    const playback = usePlayback(store), running = playback.playing || playback.time > 0.001;
    return h(RoutineTransport, { run, routine, time: playback.time, playing: playback.playing, controls: store, running, selectedId, tools });
  }

  function App({ initialProject = null, initialAgentProposal = null } = {}) {
    const [project, setStoredProject] = useState(() => initialProject || createStarterProject());
    // Every project change settles placed robot parts, so changing the robot, a heading, a linked path or history can't
    // leave one off its point.
    const setProject = useCallback((update) => setStoredProject((current) => PathLinks.settle(typeof update === 'function' ? update(current) : update)), []);
    const appUpdates = useAppUpdates();
    const plannerId = 'profiledSpline';
    const [activeIdx, setActiveIdx] = useState(0);
    const [sel, setSel] = useState({ kind: null, idx: -1 });
    const [page, setPage] = useState('plan');
    const [editorPage, setEditorPage] = useState('plan');
    const [projectKey, setProjectKey] = useState(0);
    const [libraryPreferenceKey, setLibraryPreferenceKey] = useState(() => project.name + ':' + project.paths[0].id);
    useEffect(() => { if (page !== 'robot') setEditorPage(page); }, [page]);
    const alliance = 'blue';
    const [showGrid, setShowGrid] = useState(true);
    // Official AprilTag poses on the field; off until asked for, so the field reads as before.
    const [showTags, setShowTags] = useState(false);
    const deletionAction = useRef(null), deletionSequence = useRef(0);
    const [deletionNotice, setDeletionNotice] = useState(null);
    useEffect(() => () => {
      if (deletionAction.current) deletionAction.current.active = false;
      deletionAction.current = null;
    }, []);
    const retireDeletion = useCallback((beforeHide = false) => {
      if (deletionAction.current) deletionAction.current.active = false;
      deletionAction.current = null;
      if (beforeHide && document.activeElement?.closest('.deletion-notice')
        && !document.querySelector('dialog:modal,[role="dialog"][aria-modal="true"]')) {
        // Places survive workspace replacement and navigation to Robot; the field does not.
        (document.querySelector('.toolbar .place[aria-current="page"]') || document.querySelector('.toolbar .place'))?.focus();
      }
      setDeletionNotice(null);
    }, []);
    const [fieldFocus, setFieldFocus] = useState(() => {
      try { return localStorage.getItem('bordeaux.workspace.focus') === '1'; } catch (_) { return false; }
    });
    const toggleFieldFocus = useCallback(() => {
      if (!fieldFocus) retireDeletion();
      // Hiding from inside the list hands focus to the strip that replaces it, not to the field, which has no ring of
      // its own and would show the system focus outline around the whole stage.
      if (!fieldFocus && document.activeElement?.closest('.stage-plan .library-rail')) {
        document.activeElement.blur();
        requestAnimationFrame(() => (document.querySelector('.library-restore-btn') || document.querySelector('.toolbar .place'))?.focus());
      }
      setFieldFocus(!fieldFocus);
      try {
        if (fieldFocus) localStorage.removeItem('bordeaux.workspace.focus');
        else localStorage.setItem('bordeaux.workspace.focus', '1');
      } catch (_) { /* Keep the window preference when storage is unavailable. */ }
    }, [fieldFocus, retireDeletion]);
    const [view, setView] = useState(FIT);
    // The full inspector is the "More" drawer; everyday values sit in the band under the field.
    const [inspectorOpen, setInspectorOpen] = useState(false);
    const editPreviewer = useMemo(() => PathPreview.createEditing(), []);
    useEffect(() => editPreviewer.retain(), [editPreviewer]);
    const [workSize, setWorkSize] = useState(null);
    const [bandOverride, setBandOverride] = useState(null);
    const workObserver = useRef(null);
    // The band takes the height the whole-field fit leaves free, so it never costs field scale by default.
    const workColumn = useCallback((element) => {
      workObserver.current?.disconnect();
      workObserver.current = null;
      if (!element) return;
      const stage = element.parentElement, library = element.previousElementSibling;
      // A stable no-drawer, visible-library baseline also avoids a one-frame jump before ResizeObserver.
      // Hidden rails have no layout box; their computed border-box width retains the same CSS source.
      const measure = () => {
        const w = stage.clientWidth - (library.offsetWidth || parseFloat(getComputedStyle(library).width));
        const h = stage.clientHeight;
        setWorkSize((current) => current && current.w === w && current.h === h ? current : { w, h });
      };
      measure();
      workObserver.current = new ResizeObserver(measure);
      workObserver.current.observe(stage);
    }, []);
    const libraryDurations = useMemo(() => createLibraryDurations(FinalPlanning.create()), []);
    const times = useSyncExternalStore(libraryDurations.subscribe, libraryDurations.getSnapshot, libraryDurations.getSnapshot);
    useEffect(() => () => libraryDurations.cancel(), [libraryDurations]);
    const [optimizationOpen, setOptimizationOpen] = useState(false);
    const bandMax = Math.max(BAND_MIN, Math.round((workSize?.h || 600) * 0.6));
    const bandHeight = bandOverride != null ? Math.max(BAND_MIN, Math.min(bandMax, bandOverride))
      : balancedBand(workSize);
    const [comparison, setComparison] = useState(null);
    const restoreInspectorFocus = useRef(false);
    const openInspector = useCallback(() => {
      setComparison(null);
      setOptimizationOpen(false);
      setInspectorOpen(true);
    }, []);
    const closeInspector = useCallback(() => {
      restoreInspectorFocus.current = true;
      setInspectorOpen(false);
    }, []);
    useEffect(() => {
      if (!inspectorOpen && !optimizationOpen && restoreInspectorFocus.current) {
        restoreInspectorFocus.current = false;
        document.querySelector('.pp-more')?.focus();
      }
    }, [inspectorOpen, optimizationOpen]);
    const [applied, setApplied] = useState(null);
    // The Optimize panel's Heading tab: its own search, apart from the path searches. `headingSearch` holds the last
    // search with the path it was for; `headingApplied` the path its Apply wrote.
    const [optimizationTab, setOptimizationTab] = useState('path');
    const [headingSearch, setHeadingSearch] = useState(null);
    const [headingApplied, setHeadingApplied] = useState(null);
    const [metric, setMetric] = useState('velocity');
    const [chosenTool, setTool] = useState('select');
    // What aiming the whole path replaced, offered back while that edit is still the next Undo.
    const [lookAtReplaced, setLookAtReplaced] = useState(null);
    const finishPlacement = useCallback((placedTool) => {
      setTool((current) => current === placedTool ? 'select' : current);
    }, []);
    const [waypointPreviewRequest, setWaypointPreviewRequest] = useState(null);
    const [headMenu, setHeadMenu] = useState(null);
    const [dirty, setDirty] = useState(false);
    const [agentProposal, setAgentProposal] = useState(initialAgentProposal);
    const [agentCandidateId, setAgentCandidateId] = useState(null);
    const [mcpEnabled, setMcpEnabled] = useState(false);
    const [agentSessionId] = useState(() => 'session_' + (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36)));
    const [agentEditResolutionRevision, setAgentEditResolutionRevision] = useState(0);
    const agentProposalRef = useRef(agentProposal); agentProposalRef.current = agentProposal;
    const agentProposalContext = useRef(null);
    const [robotProjectState, setRobotProjectState] = useState({ status: 'unlinked', operation: null, catalog: null, integration: null, error: '', notice: '', bookmarkId: null, recentProjects: [] });
    const robotCatalogFingerprint = useRef(null);
    if (robotProjectState.catalog && robotProjectState.catalog.semanticFingerprint) robotCatalogFingerprint.current = robotProjectState.catalog.semanticFingerprint;
    else if (!robotProjectState.operation) robotCatalogFingerprint.current = null;
    const [exportError, setExportError] = useState('');
    const [bdxNotice, setBdxNotice] = useState('');
    // What the last Save did with the path files. `seen` retires its notice; a left-out path stays on the project chip.
    const [saveReport, setSaveReport] = useState(null);
    const [problemRequest, setProblemRequest] = useState(null);
    // A candidate that could not be applied is its own fact, never an export failure.
    const [applyError, setApplyError] = useState('');
    const [projectLocation, setProjectLocation] = useState(null);
    const [saveState, setSaveStateValue] = useState({ status: 'idle', error: '' });
    // A source failure carries a try number until a save succeeds (a BDX failure means the source saved). Only attempts
    // the person starts (Retry, Save, a switch) count, so background autosaves keep the failure's text and announcement
    // steady while editing continues, and a Retry that fails again at once is still a new, announced state.
    // `saveStateEpoch` lets a cancelled Save restore exactly what it replaced, unless something newer has landed.
    const failedSaves = useRef(0), saveStateRef = useRef(saveState), saveStateEpoch = useRef(0);
    const setSaveState = useCallback((next, { user = false } = {}) => {
      const failure = next.status === 'error' && !next.retryExport, prior = saveStateRef.current;
      if (failure) failedSaves.current = user || !failedSaves.current ? failedSaves.current + 1 : failedSaves.current;
      else if (next.status !== 'saving') failedSaves.current = 0;
      // A write that starts while a source failure stands keeps that failure (its text, fixes and focus) until it
      // succeeds or fails again; `writing` marks it busy. A Reload failure line belongs to that Reload, so it goes.
      const value = failure ? { ...next, attempt: failedSaves.current }
        : next.status === 'saving' && prior.status === 'error' && !prior.retryExport ? { ...prior, reloadError: undefined, writing: true } : next;
      saveStateRef.current = value; saveStateEpoch.current += 1;
      setSaveStateValue(value);
    }, []);
    const restoreSaveState = useCallback((prior, attempts) => {
      failedSaves.current = attempts; saveStateRef.current = prior; saveStateEpoch.current += 1;
      setSaveStateValue(prior);
    }, []);
    // Durability: the last recovery copy main confirmed for this document, and the origin of a restored draft.
    const [recoveryState, setRecoveryState] = useState(null);
    const [recoveredFrom, setRecoveredFrom] = useState(null);
    // Reload from disk's receipt for the document it opened (the copy it kept), a Show file failure kept for the next
    // menu, and outcomes of menu actions announced after the menu has closed.
    const [reloadKept, setReloadKept] = useState(null);
    const [showFailure, setShowFailure] = useState(null);
    const [actionNotice, setActionNotice] = useState(null);
    const announceAction = useCallback((text) => setActionNotice((current) => ({ key: (current?.key || 0) + 1, text })), []);
    // An explicit Save's BDX regeneration after its source is saved: Git-shared Paths/*.bdx are not current until it ends.
    const [bdxPending, setBdxPending] = useState(false);
    // The live document's own recovery record is not a recovery to offer back to it.
    const [sessionRecordId, setSessionRecordId] = useState(null);
    const sessionContext = useRef(null);
    const lifecycle = useMemo(() => lifecycleApi(typeof window === 'undefined' ? null : window.bordeauxAPI), []);
    const checkpointChannel = useMemo(() => lifecycle ? createCheckpointChannel(lifecycle) : null, [lifecycle]);
    useEffect(() => () => checkpointChannel?.dispose(), [checkpointChannel]);
    // Only a load result binds document ownership. Later session reads may refresh that document's target and record.
    const adoptSessionRecord = useCallback((session, epoch) => {
      if (epoch !== documentEpoch.current || !sameDocument(sessionContext.current, session?.context) || session.context.targetGeneration < sessionContext.current.targetGeneration) return false;
      sessionContext.current = session.context; setSessionRecordId(session.recoveryRecordId || null);
      return true;
    }, []);
    const readBoundSession = useCallback(async () => {
      const epoch = documentEpoch.current, session = await lifecycle.getProjectSession();
      if (!adoptSessionRecord(session, epoch)) throw new Error('The project changed');
      return session;
    }, [adoptSessionRecord, lifecycle]);
    const refreshSessionRecord = useCallback(() => {
      if (lifecycle) void readBoundSession().catch(() => undefined);
    }, [lifecycle, readBoundSession]);
    const snapshotRevision = useRef(0), documentEpoch = useRef(0), exportSequence = useRef(0), exportJobs = useRef(new Set()), exportShown = useRef(0);
    // Counts source writes main confirmed (not chip or BDX outcomes), so an older failure never replaces a newer save.
    const sourceSaves = useRef(0);
    const nextSnapshotRevision = useCallback(() => ++snapshotRevision.current, []);
    // Startup holds the skeleton until main's bounded result (and any adoption) settles, so nothing editable flashes first.
    const [startup, setStartup] = useState(() => typeof window !== 'undefined' && typeof window.bordeauxAPI?.getProjectStartup === 'function' ? 'pending' : 'done');
    // Nothing is checkpointed until startup has settled and its accepted document (opened source or blank) is loaded:
    // the editor's initial model is never the user's, and a reload keeps main's previous target until adoption.
    const startupSettled = useRef(startup === 'done'), startupDetachFailed = useRef(false);
    // Detaches main's save target under the original startup context and token (main checks both and that no adoption
    // committed): target null, a fresh document session. The previous source comes back only as metadata. Without the
    // seam, or if main refuses, nothing is checkpointed (the unscoped newProject is deliberately not used here).
    // After a failed startup detach (and only then) a blocked save says how to continue; while startup is still pending
    // its skeleton owns the window and there is nothing to say.
    const showNoSaveTarget = useCallback(() => {
      if (startupDetachFailed.current) setProjectsDialog({ mode: 'list', returnFocus: null, notice: { blocked: 'no-target', message: 'Open or create a project to save' } });
    }, []);
    const detachStartup = useCallback(async (context, transition) => {
      const api = window.bordeauxAPI;
      if (typeof api.detachProjectStartup !== 'function') return { ok: false, fact: 'This version can’t start a new project safely' };
      try {
        const result = await api.detachProjectStartup({ context, transition });
        const location = result?.session?.location;
        return location && !location.folderPath && !location.projectPath && result.session.context.documentSessionId !== context.documentSessionId
          ? { ok: true, session: result.session } : { ok: false, fact: 'The previous project is still the save target' };
      } catch (error) { return { ok: false, fact: firstFact(error) }; }
    }, []);
    const [projectsDialog, setProjectsDialog] = useState(null);
    const [pointLinks, setPointLinks] = useState(null);
    useEffect(() => setPointLinks(null), [projectKey]);
    // Display units are an app preference stored on this machine; projects never carry or change them.
    const [unitSystem, setUnitSystemState] = useState(() => UnitPrefs.current());
    const setUnitSystem = useCallback((next) => setUnitSystemState(UnitPrefs.set(next)), []);
    const robotRestoreGeneration = useRef(0);
    const skipDirty = useRef(true);
    const editStore = useMemo(() => PathEdit.create(), []);
    const playbackStore = useMemo(() => createPlaybackStore(), []);
    const routinePlaybackStore = useMemo(() => createPlaybackStore(), []);
    const waypointPreviewer = useMemo(() => PathPreview.create(), []);
    const [waypointPreviewSnapshot, setWaypointPreviewSnapshot] = useState(() => waypointPreviewer.getSnapshot());
    const agentPreviewer = useMemo(() => PathPreview.create(), []);
    const [agentPreview, setAgentPreview] = useState(() => agentPreviewer.getSnapshot());
    useEffect(() => () => { playbackStore.destroy(); routinePlaybackStore.destroy(); }, [playbackStore, routinePlaybackStore]);
    useEffect(() => waypointPreviewer.retain(), [waypointPreviewer]);
    useEffect(() => waypointPreviewer.subscribe(() => setWaypointPreviewSnapshot(waypointPreviewer.getSnapshot())), [waypointPreviewer]);
    useEffect(() => agentPreviewer.retain(), [agentPreviewer]);
    useEffect(() => agentPreviewer.subscribe(() => setAgentPreview(agentPreviewer.getSnapshot())), [agentPreviewer]);

    useEffect(() => {
      if (!window.bordeauxAPI || typeof window.bordeauxAPI.listRecentRobotProjects !== 'function') return;
      let active = true;
      window.bordeauxAPI.listRecentRobotProjects().then((recentProjects) => {
        if (active) setRobotProjectState((current) => ({ ...current, recentProjects: Array.isArray(recentProjects) ? recentProjects : [] }));
      }).catch((error) => {
        if (active) setRobotProjectState((current) => ({ ...current, error: error && error.message ? error.message : String(error) }));
      });
      return () => { active = false; };
    }, []);

    // Link adoption shares source-save ordering, so a copy captures the selected code before rebasing it.
    const persistenceQueue = useMemo(() => createPersistenceQueue(), []);
    const applyRobotProjectConnection = useCallback((result) => {
      setExportError('');
      setRobotProjectState({
        status: 'ready',
        operation: null,
        catalog: result.catalog,
        integration: result.integration || null,
        error: '',
        notice: result.warning || '',
        bookmarkId: result.bookmarkId,
        recentProjects: result.recentProjects || [],
      });
      if (result.editorLink) { const linked = withRobotLink(projectRef.current, result.editorLink); projectRef.current = linked; setProject(linked); }
    }, []);

    // One choice at a time, and none while the saved link loads, as the project menu's disabled items already say. The
    // native Robot menu stays enabled, and a second choice would drop the answer to a link main has already changed. A
    // build or refresh waits too: its failure would end the loading state early and let such a choice in.
    const robotCodeLoading = useRef(false);
    robotCodeLoading.current = robotProjectState.status === 'loading';
    const linkRobotProject = useCallback(async () => {
      if (robotCodeLoading.current) return;
      if (!window.bordeauxAPI || typeof window.bordeauxAPI.linkRobotProject !== 'function') {
        setRobotProjectState((current) => ({ ...current, status: 'error', error: 'Robot project linking is available in the Bordeaux desktop app.' }));
        return;
      }
      const generation = ++robotRestoreGeneration.current;
      robotCodeLoading.current = true;
      setRobotProjectState(choosingRobotCode);
      try {
        await persistenceQueue.enqueue(async () => {
          if (robotRestoreGeneration.current !== generation) return;
          const result = await window.bordeauxAPI.linkRobotProject(sessionContext.current);
          if (robotRestoreGeneration.current !== generation) return;
          if (!result) {
            setRobotProjectState((current) => keepRobotCode(current));
            return;
          }
          applyRobotProjectConnection(result);
        });
      } catch (error) {
        if (robotRestoreGeneration.current !== generation) return;
        setRobotProjectState((current) => keepRobotCode(current, operationErrorMessage(error)));
      }
    }, [persistenceQueue, applyRobotProjectConnection]);

    const openRecentRobotProject = useCallback(async (id, expectedGeneration) => {
      if (!window.bordeauxAPI || typeof window.bordeauxAPI.openRecentRobotProject !== 'function') return;
      // With a generation, this restores the opened project's own saved link; without one, the user chose another.
      if (expectedGeneration == null && robotCodeLoading.current) return;
      const generation = expectedGeneration == null ? ++robotRestoreGeneration.current : expectedGeneration;
      robotCodeLoading.current = true;
      setRobotProjectState(choosingRobotCode);
      try {
        await persistenceQueue.enqueue(async () => {
          if (robotRestoreGeneration.current !== generation) return;
          const result = await window.bordeauxAPI.openRecentRobotProject(id, sessionContext.current);
          if (robotRestoreGeneration.current !== generation) return;
          applyRobotProjectConnection(result);
        });
      } catch (error) {
        if (robotRestoreGeneration.current !== generation) return;
        setRobotProjectState((current) => expectedGeneration == null ? keepRobotCode(current, operationErrorMessage(error))
          : { ...current, status: 'error', operation: null, catalog: null, integration: null, bookmarkId: null, suggestion: null, error: operationErrorMessage(error) });
      }
    }, [persistenceQueue, applyRobotProjectConnection]);

    const restoreRobotCode = useCallback(async (context, generation) => {
      setRobotProjectState((current) => ({ ...current, status: 'loading', operation: 'scan', suggestion: null }));
      try {
        const result = await window.bordeauxAPI.restoreProjectRobotCode(context);
        if (robotRestoreGeneration.current !== generation) return;
        if (result.catalog) applyRobotProjectConnection(result);
        else setRobotProjectState((current) => ({ ...current, ...result, operation: null, catalog: null, integration: null, bookmarkId: null }));
      } catch (error) {
        if (robotRestoreGeneration.current === generation) setRobotProjectState((current) => ({ ...current, status: 'missing', operation: null, catalog: null, error: operationErrorMessage(error) }));
      }
    }, [applyRobotProjectConnection]);
    const useSuggestedRobotCode = useCallback(async () => {
      const suggestion = robotProjectState.suggestion;
      if (!suggestion) return;
      const generation = ++robotRestoreGeneration.current;
      setRobotProjectState((current) => ({ ...current, status: 'loading', operation: 'scan', error: '' }));
      try {
        await persistenceQueue.enqueue(async () => {
          if (robotRestoreGeneration.current !== generation) return;
          const result = await window.bordeauxAPI.useSuggestedRobotCode(sessionContext.current, suggestion.id);
          if (robotRestoreGeneration.current === generation) applyRobotProjectConnection(result);
        });
      } catch (error) {
        if (robotRestoreGeneration.current === generation) setRobotProjectState((current) => ({ ...current, status: 'missing', operation: null, suggestion: null, error: operationErrorMessage(error) }));
      }
    }, [persistenceQueue, applyRobotProjectConnection, robotProjectState.suggestion]);

    // The robot's browser host has no project sessions and one command list, kept in its push folder: Refresh commands and
    // a push folder change read that list again, so the editor's catalog and the BDX bindings stay the same list.
    const hostCommandList = !lifecycle && typeof window !== 'undefined' && typeof window.bordeauxAPI?.restoreProjectRobotCode === 'function'
      && typeof window.bordeauxAPI.refreshRobotProject !== 'function';
    const reloadHostCommands = useCallback(() => restoreRobotCode(null, ++robotRestoreGeneration.current), [restoreRobotCode]);
    const refreshRobotProject = useCallback(async (rescan = false) => {
      if (hostCommandList) return reloadHostCommands();
      if (!window.bordeauxAPI || typeof window.bordeauxAPI.refreshRobotProject !== 'function' || robotCodeLoading.current) return;
      const generation = robotRestoreGeneration.current;
      // Like Build, a refresh keeps the link and its catalog; only the operation marks the pending work.
      setRobotProjectState((current) => ({ ...current, operation: 'refresh', error: '', notice: '' }));
      try {
        const result = await (rescan && window.bordeauxAPI.inspectLabviewCommands
          ? window.bordeauxAPI.inspectLabviewCommands(sessionContext.current) : window.bordeauxAPI.refreshRobotProject(sessionContext.current));
        if (robotRestoreGeneration.current !== generation) return;
        applyRobotProjectConnection(result);
      } catch (error) {
        if (robotRestoreGeneration.current !== generation) return;
        const reason = operationErrorMessage(error);
        setRobotProjectState((current) => ({ ...current, status: current.catalog ? 'stale' : 'error', operation: null, catalog: withRefreshFailure(current.catalog, reason), error: reason }));
      }
    }, [applyRobotProjectConnection, hostCommandList, reloadHostCommands]);

    // Main reads changed LabVIEW commands in the background (for example after a save in LabVIEW). The new
    // definitions replace the linked catalog quietly; the link, reviews and any pending operation are untouched.
    useEffect(() => window.bordeauxAPI?.onRobotCatalogChanged?.((update) => {
      if (!update?.catalog || !sameContext(update.context, sessionContext.current)) return;
      setRobotProjectState((current) => current.catalog && (current.status === 'ready' || current.status === 'stale') && !current.operation
        ? { ...current, status: 'ready', catalog: update.catalog, error: '' } : current);
    }), []);

    const usedCommandKey = useMemo(() => {
      const ids = new Set();
      for (const path of project.paths) for (const marker of path.markers || []) for (const invocation of markerInvocations(marker)) if (invocation.commandId) ids.add(invocation.commandId);
      for (const routine of project.routines || []) AUTO.walk(routine.nodes, node => { if (node.invocation?.commandId) ids.add(node.invocation.commandId); });
      return JSON.stringify([...ids].sort());
    }, [project]);
    // Command loads can name any command in the linked robot code or already used by this project.
    const robotCommands = useMemo(() => {
      const listed = (robotProjectState.catalog?.commands || []).map((command) => ({ id: command.id, label: command.label || command.id }));
      const ids = new Set(listed.map((command) => command.id));
      return [...listed, ...JSON.parse(usedCommandKey).filter((id) => !ids.has(id)).map((id) => ({ id, label: id }))];
    }, [robotProjectState.catalog, usedCommandKey]);
    useEffect(() => {
      const api = window.bordeauxAPI, catalog = robotProjectState.catalog;
      if (!api?.ensureCommandWrappers || !catalog || robotProjectState.status !== 'ready' || robotProjectState.operation) return;
      const ids = JSON.parse(usedCommandKey).filter(id => catalog.commands.some(command => command.id === id && command.labviewConnector));
      if (!ids.length) return;
      let current = true;
      const context = sessionContext.current;
      void api.ensureCommandWrappers(context, ids).then((result) => {
        // The first time Bordeaux fills its wrapper references VI, the team still has to place it on Autonomous.vi once.
        // That happens only once, so it is kept even when a newer check replaced this one, as long as the project is the same.
        if (result?.referencesCreated && sameContext(context, sessionContext.current)) setRobotProjectState(state => ({ ...state, notice: 'Created Bordeaux Command Wrappers.vi beside the robot project. Place it once on the Autonomous.vi block diagram.' }));
        if (!current) return;
        // The menu shows a fact's first sentence, so the message itself (which names the VI) leads.
        const wrapperError = result?.referencesError || '';
        setRobotProjectState(state => state.wrapperError === wrapperError ? state : { ...state, wrapperError });
      }, error => {
        if (current) setRobotProjectState(state => ({ ...state, wrapperError: 'Couldn’t prepare command wrapper. ' + operationErrorMessage(error) }));
      });
      return () => { current = false; };
    }, [usedCommandKey, projectKey, robotProjectState.catalog, robotProjectState.status, robotProjectState.operation]);

    const buildRobotCatalog = useCallback(async () => {
      if (!window.bordeauxAPI || typeof window.bordeauxAPI.buildRobotCatalog !== 'function' || robotCodeLoading.current) return;
      const generation = robotRestoreGeneration.current;
      setRobotProjectState((current) => ({ ...current, operation: 'build', error: '', notice: '' }));
      try {
        const result = await window.bordeauxAPI.buildRobotCatalog(sessionContext.current);
        if (robotRestoreGeneration.current !== generation) return;
        // A successful build is quiet: the code status row shows the built catalog.
        if (result) applyRobotProjectConnection(result);
        else setRobotProjectState((current) => ({ ...current, operation: null }));
      } catch (error) {
        if (robotRestoreGeneration.current !== generation) return;
        setRobotProjectState((current) => ({ ...current, operation: null, status: current.catalog ? 'stale' : 'error', error: operationErrorMessage(error) }));
      }
    }, [applyRobotProjectConnection]);

    const routineLibrary = routineState(project);
    const routines = routineLibrary.routines;
    const routine = routines.find((candidate) => candidate.id === routineLibrary.activeRoutineId) || routines[0];
    // One chronological journal; each surface undoes only its own scope or project-wide changes.
    const history = useMemo(() => createUndoHistory(), []);
    // About robot parts on linked waypoints: why a change wasn't made, or what it did that its control doesn't show.
    const [partNotice, setPartNotice] = useState(null);
    const recordUndo = useCallback((entry) => {
      history.record(entry);
      setPartNotice((shown) => shown?.refused ? null : shown);
      const action = deletionAction.current;
      if (action && history.peekUndo(action.scopes) !== action.entry) retireDeletion();
      force((x) => x + 1);
      return entry;
    }, [history, retireDeletion]);
    // Advances only when a command branch's owner is replaced: the active routine changes, a command or output
    // replaces its routes, or routine Undo/Redo restores content. Ordinary field and step edits keep it.
    const branchGeneration = useRef(0);
    const commitRoutineState = useCallback((update) => {
      const current = projectRef.current, before = routineState(current);
      const next = update(clone(before));
      const entry = recordUndo({ scope: ROUTINE_SCOPE, touches: [ROUTINE_SCOPE], kind: 'routines', state: clone(before) });
      if (next.activeRoutineId !== before.activeRoutineId) branchGeneration.current += 1;
      // Compute once outside a replayable updater; Undo never downgrades source 1.1.
      projectRef.current = promoteRoutineProjectSchema(withRoutineState(current, next));
      setProject((value) => promoteRoutineProjectSchema(withRoutineState(value, next)));
      return entry;
    }, [recordUndo]);
    const setRoutine = useCallback((update) => commitRoutineState((state) => {
      const current = state.routines.find((candidate) => candidate.id === state.activeRoutineId) || state.routines[0];
      const value = typeof update === 'function' ? update(current) : update;
      return { ...state, routines: state.routines.map((candidate) => candidate.id === current.id ? value : candidate) };
    }), [commitRoutineState]);
    // Local preview choices: one route per branch and passes per conditional repeat. Never saved.
    const [routineOutcomes, setRoutineOutcomes] = useState({});
    const [routinePasses, setRoutinePasses] = useState({});
    // A repeat's count while it runs until an output, by step, so switching back restores it.
    const fixedCounts = useRef(Object.create(null)); // By routine, then step; imported IDs can hold any text.
    const [routineSel, setRoutineSel] = useState(null);
    // Where an open add-step slot lands (RoutinePanel reports it), so the open inspector shows the slot, not the old step.
    const [routineSlot, setRoutineSlot] = useState(null);
    // The routine's source library renders into this left-rail host while a step is added or a path changed; the flow
    // owns it, and the inspector's Change path reaches it through `routineSource`.
    const [routineSourceHost, setRoutineSourceHost] = useState(null);
    const routineSource = useRef(null);
    const [routineCollapsed, setRoutineCollapsed] = useState({});

    const robot = project.robot;
    // A tank drive faces where it drives, so it has nothing to aim.
    const canLookAt = robot.drive !== 'tank', tool = chosenTool === 'lookAt' && !canLookAt ? 'select' : chosenTool;
    const accent = ACCENT;
    useEffect(() => {
      if (waypointPreviewRequest) requestWaypointPreview(waypointPreviewer, waypointPreviewRequest, robot, plannerId);
    }, [waypointPreviewer, waypointPreviewRequest, robot, plannerId]);
    const waypointPreview = waypointPreviewResult(waypointPreviewSnapshot, waypointPreviewRequest);

    const doc = project.paths[activeIdx];
    const docRef = useRef(doc); docRef.current = doc;
    const projectRef = useRef(project); projectRef.current = project;
    const catalogRef = useRef(null); catalogRef.current = robotProjectState.catalog;
    const dirtyRef = useRef(dirty); dirtyRef.current = dirty;
    const autosaveRevision = useRef(0);
    const bdxSaveFailure = useRef(null);
    // A source save's chip: saved, or the last BDX failure still waiting for its retry.
    const savedState = () => bdxSaveFailure.current ? { status: 'error', ...bdxSaveFailure.current, retryExport: true } : { status: 'saved', error: '' };
    const autosaveTimer = useRef(0);
    const draftInputGeneration = useRef(0);
    const [, force] = useState(0);
    const updateDirty = useCallback((next) => {
      dirtyRef.current = next;
      setDirty(next);
      if (window.bordeauxAPI && typeof window.bordeauxAPI.setDirty === 'function') window.bordeauxAPI.setDirty(next);
    }, []);
    const flushProjectDraft = useCallback(() => flushFocusedProjectDraft(document, flushSync), []);
    const markAgentProposalStale = useCallback(() => {
      const current = agentProposalRef.current;
      if (!current || current.status !== 'ready') return;
      const stale = { ...current, status: 'stale' };
      agentProposalRef.current = stale;
      setAgentProposal(stale);
      if (window.bordeauxAPI && typeof window.bordeauxAPI.updateAgentProposalStatus === 'function') {
        window.bordeauxAPI.updateAgentProposalStatus(current.id, 'stale');
      }
    }, []);
    const materializeProject = useCallback(() => {
      const base = projectRef.current;
      const draft = editStore.getSnapshot();
      const materialized = editStore.materialize(base);
      if (!draft || materialized === base) return base;
      const before = base.paths.find((path) => path.id === draft.id);
      return PathLinks.settle(PathLinks.sync(materialized, draft.id, before));
    }, [editStore]);
    const agentSync = useMemo(() => createAgentSessionSync({
      sessionId: agentSessionId,
      send: (snapshot) => window.bordeauxAPI?.publishAgentSession?.(snapshot),
      capture: () => ({ project: projectRef.current, materialized: materializeProject(), activePathId: docRef.current?.id, editRevision: editStore.getRevision() }),
      onPublish: (revision) => { if (agentProposalRef.current?.baseRevision !== revision) markAgentProposalStale(); },
      onAccessChange: (enabled) => { setMcpEnabled(enabled); markAgentProposalStale(); },
      events: typeof window === 'undefined' ? null : window,
    }), [agentSessionId, editStore, markAgentProposalStale, materializeProject]);
    // A Push review holds files built for the robot selected at the time, so selecting another robot counts as a
    // changed project there. The first robot getting its id, when an older project gains its list, is not a switch.
    const robotEpoch = useRef({ id: project.activeRobotId, count: 0 });
    if (robotEpoch.current.id !== project.activeRobotId) {
      if (robotEpoch.current.id || project.robots?.length > 1) robotEpoch.current.count += 1;
      robotEpoch.current.id = project.activeRobotId;
    }
    // The address the user last saved or trusted here, which makes it the active one.
    const [savedEndpoint, setSavedEndpoint] = useState(null);
    const pushController = useRobotPushController({ getProject: materializeProject, projectKey: projectKey + ':' + robotEpoch.current.count, catalogKey: robotProjectState.catalog?.catalogHash, bookmarkKey: robotProjectState.bookmarkId,
      // An address set up in the connection dialog belongs to the robot selected at the time. An editor served by the
      // robot pushes only to that robot, so project robot addresses play no part there.
      // The ref changes at once: a Push that waited for this address checks it against the project straight after.
      onEndpointChosen: (endpoint) => {
        if (SERVED_BY_ROBOT) return;
        setSavedEndpoint({ projectKey, endpoint });
        if (!projectRef.current.robots) return;
        const next = setRobotConnection(projectRef.current, endpoint); projectRef.current = next; setProject(next);
      },
      ...(hostCommandList ? { onDirectoryChanged: reloadHostCommands } : {}) });
    // Pull from robot's Apply: the file's details replace that robot's as one Undo step (kind 'robot' in undoHistory.ts),
    // which puts back the robot's whole earlier details, only while they are still exactly as Apply left them.
    const getDocumentEpoch = useCallback(() => documentEpoch.current, []);
    const applyRobotFile = useCallback((robotId, details) => {
      const current = projectRef.current, before = robotDetailsOf(current, robotId);
      if (!before) return false;
      const next = replaceRobotDetails(current, robotId, details);
      recordUndo({ scope: PROJECT_SCOPE, touches: [], kind: 'robot', change: captureRobotChange(robotId, before, robotDetailsOf(next, robotId)) });
      projectRef.current = next; setProject(next);
      return true;
    }, [recordUndo]);
    // A count that advances on any project change, committed or still a path draft, so Pull applies only what it checked.
    const pullRevision = useRef({ project: null, editRevision: null, count: 0 });
    const getProjectRevision = useCallback(() => {
      const seen = pullRevision.current, editRevision = editStore.getRevision();
      if (seen.project !== projectRef.current || seen.editRevision !== editRevision) pullRevision.current = { project: projectRef.current, editRevision, count: seen.count + 1 };
      return pullRevision.current.count;
    }, [editStore]);
    const robotPull = useRobotPull({ getProject: materializeProject, projectRevision: getProjectRevision, connection: pushController, onApply: applyRobotFile, projectKey, projectEpoch: getDocumentEpoch });
    // The library edits which paths Push sends and the toolbar sends them, so App holds the one choice.
    const pushSelection = usePushSelection({ preferenceKey: libraryPreferenceKey, paths: project.paths, activePathId: doc.id });
    const rememberPushSelection = useRef(pushSelection.rememberFor); rememberPushSelection.current = pushSelection.rememberFor;
    const enqueuePersistence = useCallback((operation) => persistenceQueue.enqueue(operation), [persistenceQueue]);
    // One background checkpoint: a recovery copy first, then the source when there is a folder. Its own revision and
    // context match the updates (registered before invoking); receipts here are storage facts, never departure permits.
    const checkpointBackground = useCallback(async (project) => {
      const epoch = documentEpoch.current, session = await readBoundSession(), revision = nextSnapshotRevision();
      const noteRecovery = (update) => { const recovery = recoveryOutcome(update); if (recovery && epoch === documentEpoch.current) setRecoveryState(recovery); };
      const update = await new Promise((resolve) => {
        const stop = checkpointChannel.watch(checkpointMatch({ mode: 'background', snapshotRevision: revision, context: session.context }), (next) => {
          noteRecovery(next);
          if (next.source !== 'pending') { stop(); resolve(next); }
        });
        lifecycle.checkpointProject({ context: session.context, snapshotRevision: revision, project }).then((next) => { stop(); resolve(next); },
          (error) => { stop(); resolve({ source: 'failed', sourceFact: operationErrorMessage(error), recovery: 'failed', recoveryFact: 'Recovery copy could not be saved' }); });
      });
      noteRecovery(update);
      // A first save advances main's target and a recovery copy may land in another record; later requests name both.
      await readBoundSession().catch(() => undefined);
      if (update.source === 'saved') sourceSaves.current += 1;
      return { saved: update.source === 'saved', location: update.location, canonicalProject: update.canonicalProject,
        ...(update.source === 'failed' || update.source === 'timed-out' ? { error: update.sourceFact || 'Couldn’t write the project', sourceChange: sourceChangeOf(update) } : {}) };
    }, [checkpointChannel, lifecycle, nextSnapshotRevision, readBoundSession]);
    const persistSource = useCallback((project) => lifecycle ? checkpointBackground(project) : window.bordeauxAPI.autosaveProject(project), [checkpointBackground, lifecycle]);
    const invalidateScheduledAutosave = useCallback(() => {
      autosaveRevision.current += 1;
      if (autosaveTimer.current) window.clearTimeout(autosaveTimer.current);
      autosaveTimer.current = 0;
    }, []);
    const scheduleAutosave = useCallback((immediate, { user = false } = {}) => {
      // While Reload from disk holds the queue nothing new is scheduled; it never restarts saves when it ends.
      if (!window.bordeauxAPI || (!lifecycle && typeof window.bordeauxAPI.autosaveProject !== 'function') || !startupSettled.current || persistenceQueue.held()) return;
      const revision = ++autosaveRevision.current;
      if (autosaveTimer.current) window.clearTimeout(autosaveTimer.current);
      autosaveTimer.current = 0;
      const persist = () => enqueuePersistence(async () => {
        if (revision !== autosaveRevision.current || !startupSettled.current) return;
        // A checkpoint records unsaved work; a just-loaded or already saved model has none (and an empty first-use
        // document must not become a recovery to offer back).
        if (lifecycle && !user && !dirtyRef.current && !hasProjectInputDraft() && !editStore.getSnapshot()) return;
        const pendingInput = hasProjectInputDraft();
        const draftGeneration = draftInputGeneration.current;
        const sourceProject = projectRef.current;
        const editRevision = editStore.getRevision();
        setSaveState({ status: 'saving', error: '' });
        const result = await persistSource(materializeProject());
        if (revision === autosaveRevision.current) {
          if (result?.location) setProjectLocation(result.location);
          setSaveState(result?.error ? { status: 'error', error: result.error, sourceChange: result.sourceChange } : bdxSaveFailure.current ? { status: 'error', ...bdxSaveFailure.current, retryExport: true } : { status: result?.saved && !pendingInput && !hasProjectInputDraft() ? 'saved' : 'draft', error: '' }, { user });
        }
        if (revision === autosaveRevision.current && sourceProject === projectRef.current
          && editRevision === editStore.getRevision() && draftGeneration === draftInputGeneration.current
          && !pendingInput && !hasProjectInputDraft() && !editStore.getSnapshot() && result && result.saved) updateDirty(false);
      });
      if (immediate === true) {
        void persist().catch((error) => { if (revision === autosaveRevision.current) setSaveState({ status: 'error', error: operationErrorMessage(error) }, { user }); });
        return;
      }
      autosaveTimer.current = window.setTimeout(() => {
        autosaveTimer.current = 0;
        void persist().catch((error) => { if (revision === autosaveRevision.current) setSaveState({ status: 'error', error: operationErrorMessage(error) }); });
      }, 900);
    }, [editStore, enqueuePersistence, lifecycle, materializeProject, persistSource, persistenceQueue, setSaveState, updateDirty]);

    useEffect(() => {
      const onDraftInput = (event) => {
        if (noteProjectDraftInput(event.target, dirtyRef.current, () => updateDirty(true), scheduleAutosave)) {
          draftInputGeneration.current += 1;
        }
      };
      // React must record the draft before dirty-state rendering can restore the
      // controlled input value. Observe after its root input handler has run.
      document.addEventListener('input', onDraftInput);
      return () => document.removeEventListener('input', onDraftInput);
    }, [scheduleAutosave, updateDirty]);

    useEffect(() => {
      const activePathId = project.paths[activeIdx] && project.paths[activeIdx].id;
      if (!activePathId || (project.editor && project.editor.activePathId === activePathId)) return;
      setProject((current) => ({ ...current, editor: { ...(current.editor || {}), activePathId } }));
    }, [activeIdx, project.paths, project.editor && project.editor.activePathId]);

    useEffect(() => {
      if (skipDirty.current) skipDirty.current = false;
      else updateDirty(true);
    }, [project, updateDirty]);
    useEffect(() => scheduleAutosave(), [project, scheduleAutosave]);
    // A selected link belongs to the source project; do not wait for another geometry edit or the debounce.
    const savedLinkKey = JSON.stringify([project.editor?.labviewProjectPath, project.editor?.robotProjectBookmarkId]);
    const previousLinkKey = useRef(savedLinkKey);
    useEffect(() => {
      const changed = previousLinkKey.current !== savedLinkKey;
      previousLinkKey.current = savedLinkKey;
      if (changed && robotProjectState.status === 'ready') scheduleAutosave(true);
    }, [savedLinkKey, robotProjectState.status, scheduleAutosave]);
    useEffect(() => editStore.subscribe(() => {
      const draft = editStore.getSnapshot();
      const canceled = !draft && editStore.getLastResolution() === 'cancel';
      if (!draft && !canceled) return;
      markAgentProposalStale();
      if (canceled) setAgentEditResolutionRevision((revision) => revision + 1);
      if (canceled || !dirtyRef.current) updateDirty(true);
      scheduleAutosave(canceled);
    }), [editStore, markAgentProposalStale, scheduleAutosave, updateDirty]);
    useEffect(() => () => {
      if (autosaveTimer.current) window.clearTimeout(autosaveTimer.current);
    }, []);
    useEffect(() => markAgentProposalStale(), [project, activeIdx, markAgentProposalStale]);
    useEffect(() => {
      if (robotProjectState.operation) return;
      const current = agentProposalRef.current;
      if (current?.status === 'ready' && current.baseRobotCatalogFingerprint
        && current.baseRobotCatalogFingerprint !== robotCatalogFingerprint.current) markAgentProposalStale();
    }, [robotProjectState.operation, robotProjectState.catalog && robotProjectState.catalog.semanticFingerprint, markAgentProposalStale]);
    useEffect(() => {
      const api = window.bordeauxAPI;
      if (!api || typeof api.getMcpStatus !== 'function') return undefined;
      let active = true;
      const receive = (status) => { if (active) agentSync.setAccess(status); };
      api.getMcpStatus().then(receive).catch(() => undefined);
      const unsubscribe = typeof api.onMcpStatus === 'function' ? api.onMcpStatus(receive) : null;
      return () => { active = false; if (unsubscribe) unsubscribe(); };
    }, [agentSync]);
    useEffect(() => agentSync.schedule(), [project, activeIdx, agentEditResolutionRevision, doc.id, agentSync]);
    useEffect(() => {
      if (!window.bordeauxAPI || typeof window.bordeauxAPI.onAgentProposal !== 'function') return;
      let active = true;
      let receivedLiveProposal = false;
      let lastProposalKey = '';
      const receiveProposal = (proposal) => {
        if (!active || !proposal) return;
        const proposalKey = proposal.id + ':' + proposal.status;
        if (proposalKey === lastProposalKey) return;
        lastProposalKey = proposalKey;
        const publishedContext = agentSync.published();
        const currentActivePathId = docRef.current && docRef.current.id;
        const stale = !agentProposalMatchesPublishedContext(proposal, agentSessionId, publishedContext, {
          project: projectRef.current,
          activePathId: currentActivePathId,
          editRevision: editStore.getRevision(),
          robotCatalogFingerprint: robotCatalogFingerprint.current,
          hasDraft: Boolean(editStore.getSnapshot()),
        });
        const received = stale && proposal.status === 'ready' ? { ...proposal, status: 'stale' } : proposal;
        agentProposalContext.current = {
          id: proposal.id,
          published: publishedContext,
        };
        agentProposalRef.current = received;
        if (stale && proposal.status === 'ready' && window.bordeauxAPI.updateAgentProposalStatus) window.bordeauxAPI.updateAgentProposalStatus(proposal.id, 'stale');
        if (window.bordeauxAPI.acknowledgeAgentProposal) {
          const receiptRevision = publishedContext ? publishedContext.revision : agentSync.revision() >= 0 ? agentSync.revision() : proposal.baseRevision;
          const receiptActivePathId = publishedContext ? publishedContext.activePathId : currentActivePathId || proposal.baseActivePathId;
          window.bordeauxAPI.acknowledgeAgentProposal(proposal.id, agentSessionId, receiptRevision, receiptActivePathId, !stale);
        }
        setAgentProposal(received);
        setAgentCandidateId(proposal.recommendedCandidateId || null);
        retireDeletion(true);
        setPage(proposal.operation === 'configureRobot' ? 'robot' : 'plan');
      };
      const unsubscribe = window.bordeauxAPI.onAgentProposal((proposal) => {
        receivedLiveProposal = true;
        receiveProposal(proposal);
      });
      if (typeof window.bordeauxAPI.getActiveAgentProposal === 'function') {
        Promise.resolve(window.bordeauxAPI.getActiveAgentProposal()).then((proposal) => {
          if (!receivedLiveProposal) receiveProposal(proposal);
        }).catch(() => undefined);
      }
      return () => { active = false; unsubscribe(); };
    }, [agentSessionId, agentSync, editStore]);
    useEffect(() => {
      const pauseHiddenPlayback = () => {
        if (document.hidden) { playbackStore.pause(); routinePlaybackStore.pause(); }
      };
      document.addEventListener('visibilitychange', pauseHiddenPlayback);
      return () => document.removeEventListener('visibilitychange', pauseHiddenPlayback);
    }, []);

    // A search candidate is only a preview. Apply writes the chosen curve into the path.
    const optimizer = useMemo(() => PathOptimization.create({ getProject: () => projectRef.current }), []);
    const optimizationState = useSyncExternalStore(optimizer.subscribe, optimizer.getSnapshot, optimizer.getSnapshot);
    useEffect(() => { optimizer.sync(); }, [optimizer, project]);
    useEffect(() => () => optimizer.cancel(), [optimizer]);
    // A rename or an edit to another path's command load leaves planning inputs, and so the plan, as they were.
    const planningKey = useMemo(() => pathPlanningKey(doc, robot, project.field), [doc, robot, project.field]);
    const planningPath = useMemo(() => ({ ...doc }), [projectKey, doc.id, planningKey]);
    const planningRobot = useMemo(() => robot, [projectKey, planningKey]);
    const planningField = useMemo(() => project.field, [projectKey, planningKey]);
    const editing = useEditingPlanning(planningPath, planningRobot, planningField);
    const { normal, baselineTime } = useOptimizerComparison({ editing,
      context: { path: planningPath, robot: planningRobot, field: planningField, plannerId, previewDensity: PERSEG, projectionVersion: 1 } });
    const optimizationEntry = optimizationState.paths[doc.id];
    const currentSearch = optimizationEntry?.key === planningKey ? optimizationEntry : null;
    const candidate = currentSearch?.value ?? null;
    const normalReady = normal.status === 'ready';
    const normalError = editing.comparisonError || normal.error;
    const headingOpen = page === 'plan' && optimizationOpen && optimizationTab === 'heading';
    const headingKey = useMemo(() => headingSearchKey(projectKey, doc.id, planningKey, robot.cameras),
      [projectKey, doc.id, planningKey, robot.cameras]);
    const currentHeading = headingSearch?.key === headingKey ? headingSearch : null;
    const headingResult = currentHeading?.result ?? null;
    const comparisonMode = comparison?.documentKey === projectKey && comparison.id === doc.id && comparison.key === planningKey
      && (comparison.mode !== 'heading' || (headingOpen && headingResult)) ? comparison.mode : 'selected';
    // One path search reply carries both results: its own trajectory is the new route, and `shape` keeps the drawn shape.
    // The turned path as the field and timeline draw it: its own geometry, timed by the planner's plan of it.
    const headingPreview = useMemo(() => headingResult
      ? projectEditingTiming(editingGeometry(headingResult.path, PERSEG, robot), headingResult.trajectory) : null, [headingResult, robot]);
    const headingBlocker = useMemo(() => headingOpen
      ? headingForTagsBlocker({ path: doc, robot, field: project.field }, FIELD_TAGS) : null, [headingOpen, doc, robot, project.field]);
    const selectedPreview = comparisonMode === 'candidate' ? candidate : comparisonMode === 'shape' ? candidate?.shape
      : comparisonMode === 'heading' ? headingPreview
      : comparisonMode === 'normal' && normalReady ? normal.value : null;
    // The path just written by Apply, until it changes again; the panel says so instead of offering a search.
    const justApplied = applied?.documentKey === projectKey && applied.path === doc;
    // The optimizer replaces the display only with a chosen comparison; otherwise the editing result stays
    // on screen, so opening or closing it never swaps timing sources.
    const comparing = optimizationOpen && Boolean(selectedPreview);
    const derivation = comparing
      ? { value: selectedPreview, path: doc, current: true, pending: false, error: null, errorKind: null }
      : { value: editing.value, path: doc, current: true, pending: editing.pending, error: null, errorKind: null };
    // Problems never block editing; they are drawn on the path and timeline. A failed timing job keeps
    // the geometry editable and offers another try.
    // A path with fewer than two waypoints is unfinished authoring (a blank first-use path, or one being drawn), not
    // a failure: no problem marks or failure notice, a placement hint instead, and Push stays unavailable.
    const unfinishedPath = (doc.waypoints?.length || 0) < 2;
    const editingFailure = editing.status === 'error' && !unfinishedPath ? editing.error : null;
    const planIssues = comparing || unfinishedPath ? [] : editing.issues;
    const derivedValue = derivation.value || PENDING_PATH_PREVIEW;
    const derived = unfinishedPath && derivedValue.checks?.length ? { ...derivedValue, checks: [] } : derivedValue;
    const derivationCurrent = derivation.current;
    const reverseDistance = currentPathLength(derivation);
    useEffect(() => { if (!derivationCurrent) playbackStore.pause(); }, [derivationCurrent, playbackStore]);

    // The editor keeps provisional previews visible; only a ready, current result is its selected trajectory.
    // The hook builds a new error object each render; only its message identifies the failure.
    const editingErrorMessage = editing.error?.message || null;
    // Library time is the strict trajectory's; display-only best-effort timing never counts.
    const selectedOutcome = useMemo(() => {
      if (editing.pending) return { status: 'pending' };
      return editing.ready ? { status: 'ready', seconds: editing.trajectory.totalTimeS, ends: trajectoryEnds(editing.trajectory), collisions: collisionsOf(editing.issues) }
        : { status: 'error', message: editingErrorMessage || 'This path has a problem.' };
    }, [editing.pending, editing.ready, editing.trajectory, editing.issues, editingErrorMessage]);
    useEffect(() => {
      libraryDurations.update(
        { paths: project.paths, robot, field: project.field, plannerId, currentPath: doc, currentKey: planningKey },
        { id: doc.id, ...durationResult(selectedOutcome) },
      );
    }, [libraryDurations, project.paths, robot, project.field, plannerId, doc, planningKey, selectedOutcome]);

    const writeDoc = useCallback((nd, partPoints) => {
      setProject((pr) => replaceEditedPath(pr, nd, partPoints));
    }, []);
    // An edit, unlike Undo, Redo or Apply, also settles which waypoints still count as added by Optimize.
    const writeEdit = useCallback((nd) => writeDoc(settleOptimizerWaypoints(docRef.current, nd)), [writeDoc]);
    // Writing a path re-syncs linked positions, so its entry also touches every linked path.
    const beginHistory = useCallback((waypointOrderChanged = false) => {
      const path = docRef.current;
      recordUndo({ scope: pathScope(path.id), touches: linkedPathIds(projectRef.current, path.id).map(pathScope), kind: 'path', path: editablePath(path), partPoints: PathLinks.linkedPartPoints(projectRef.current, path.id), waypointOrderChanged });
    }, [recordUndo]);
    const beginEdit = useCallback(() => {
      if (editStore.getSnapshot()) return;
      editStore.begin(editablePath(docRef.current));
    }, [editStore]);
    const finishEdit = useCallback(() => {
      const draft = editStore.getSnapshot();
      if (draft && JSON.stringify(draft) === JSON.stringify(docRef.current)) {
        // Cancel unchanged gestures so retained draft previews and history both clear.
        editStore.cancel();
        return;
      }
      const next = editStore.finish();
      if (!next) return;
      beginHistory();
      writeEdit(next);
    }, [beginHistory, editStore, writeEdit]);
    const deletionEpoch = documentEpoch.current;
    const deletionContext = useRef(null);
    deletionContext.current = { page, projectKey };
    const preflightDeletion = useCallback(() => {
      if (deletionEpoch !== documentEpoch.current || projectTransitionRef.current
        || document.querySelector('dialog:modal,[role="dialog"][aria-modal="true"]')) return false;
      if (!flushProjectDraft()) return false;
      flushSync(() => finishEdit());
      return deletionEpoch === documentEpoch.current && !projectTransitionRef.current
        && !document.querySelector('dialog:modal,[role="dialog"][aria-modal="true"]');
    }, [deletionEpoch, flushProjectDraft, finishEdit]);
    const announceDeletion = (entry, message, detail) => {
      if (!entry) return;
      retireDeletion();
      const action = { id: ++deletionSequence.current, entry, scopes: entry.scope === ROUTINE_SCOPE ? [ROUTINE_SCOPE, PROJECT_SCOPE] : [PROJECT_SCOPE],
        epoch: documentEpoch.current, active: true, message, detail };
      deletionAction.current = action; setDeletionNotice(action);
    };
    const undoDeletion = (action) => {
      const eligible = () => action?.active && deletionAction.current === action && action.epoch === documentEpoch.current
        && history.peekUndo(action.scopes) === action.entry;
      if (!eligible() || !preflightDeletion() || !eligible()) return false;
      const applied = history.undo(action.scopes, (entry) => applyUndoEntryRef.current(entry));
      if (applied) { retireDeletion(); force((x) => x + 1); }
      return applied;
    };
    const cancelEdit = useCallback(() => {
      return editStore.cancel();
    }, [editStore]);
    /** Makes one edit of the open path. Returns false, and says why, when a linked robot part rules it out. */
    const commit = useCallback((fn, waypointOrderChanged = false) => {
      cancelEdit();
      const next = fn(editablePath(docRef.current)), refusal = PathLinks.partRefusal(projectRef.current, next);
      if (refusal) { setPartNotice({ ...refusal, refused: true }); return false; }
      beginHistory(waypointOrderChanged);
      writeEdit(next);
      return true;
    }, [beginHistory, cancelEdit, writeEdit]);
    useEffect(() => {
      const draft = editStore.getSnapshot();
      if (draft && doc && draft.id !== doc.id) cancelEdit();
    }, [doc && doc.id, editStore, cancelEdit]);
    const mutate = useCallback((fn) => {
      const draft = editStore.getSnapshot();
      if (!draft) { writeEdit(fn(editablePath(docRef.current))); return; }
      editStore.update(placeWaypoints(fn(editablePath(draft)), projectRef.current.robot));
    }, [editStore, writeEdit]);

    // After a project-wide undo or redo, keep the edited path visible when it still exists.
    const showPathAfterProjectChange = (next, preferredId) => {
      const currentId = docRef.current?.id;
      const id = [preferredId, currentId].find((candidate) => candidate && next.paths.some((path) => path.id === candidate));
      const index = id ? next.paths.findIndex((path) => path.id === id) : Math.max(0, Math.min(activeIdx, next.paths.length - 1));
      setActiveIdx(index); setSel({ kind: null, idx: -1 });
      if (next.paths[index].id !== currentId) playbackStore.reset();
    };
    // Reordering paths moves the open one; it stays open at its new index.
    const keepOpenPath = (next) => {
      const index = next.paths.findIndex((path) => path.id === docRef.current?.id);
      if (index >= 0) setActiveIdx(index);
    };
    /** Performs one journal entry and returns the entry that reverses it, or null to keep it. */
    const applyUndoEntry = (entry) => {
      const current = projectRef.current;
      if (entry.kind === 'path') {
        const path = current.paths.find((candidate) => candidate.id === entry.path.id);
        if (!path) return null;
        const restored = withLibraryFields(entry.path, path), refusal = PathLinks.secondPartRefusal(current, { ...current, paths: current.paths.map((item) => item === path ? restored : item) });
        if (refusal) { setPartNotice({ ...refusal, refused: true }); return null; }
        writeDoc(restored, entry.partPoints);
        // Positional selections can point to another item after insertion, removal or waypoint reorder.
        const list = { wp: 'waypoints', seg: 'waypoints', rt: 'targets', em: 'markers', cr: 'ranges' }[sel.kind];
        if (list && path.id === docRef.current?.id && ((path[list] || []).length !== (entry.path[list] || []).length
          || (list === 'waypoints' && entry.waypointOrderChanged))) setSel({ kind: null, idx: -1 });
        return { ...entry, path: editablePath(path), partPoints: PathLinks.linkedPartPoints(current, path.id) };
      }
      if (entry.kind === 'routines') {
        // Restored synchronously, as commits are, so a second history step before render inverts this state;
        // the functional update keeps unrelated project changes queued since.
        const inverse = { ...entry, state: clone(routineState(current)) }, restored = clone(entry.state);
        branchGeneration.current += 1;
        projectRef.current = promoteRoutineProjectSchema(withRoutineState(current, restored));
        setProject((value) => promoteRoutineProjectSchema(withRoutineState(value, restored)));
        // The selected step stays selected (with its inspector) when it still exists in the same routine after the step back.
        const activeId = inverse.state.activeRoutineId, restoredActive = restored.routines.find((routine) => routine.id === restored.activeRoutineId);
        setRoutineSel((selected) => selected && restored.activeRoutineId === activeId && restoredActive && AUTO.findNode(restoredActive, selected) ? selected : null);
        return inverse;
      }
      // Robot actions never change paths or routines (a duplicate shares its original's power estimates), so restoring a
      // snapshot can't lose another robot's estimates.
      const applied = applyProjectEntry(current, entry, docRef.current?.id ?? null);
      if (!applied) {
        // A refused robot change says why; one that can never apply again leaves the journal (robotChangeRefusal).
        const refusal = entry.kind === 'robot' && robotChangeRefusal(current, entry.change);
        if (refusal) alert(refusal.refused);
        return refusal && !refusal.keep ? DROP_UNDO : null;
      }
      // A removed path blocks the step only while a routine that stays still uses it.
      const removed = current.paths.filter((path) => !applied.project.paths.some((candidate) => candidate.id === path.id));
      const staying = routineState(applied.project).routines;
      const referenced = removed.find((path) => referencingRoutines(staying, path.id).length);
      if (referenced) {
        alert('“' + referenced.name + '” is used by ' + referencingRoutines(staying, referenced.id).map((item) => item.name).join(', ') + '. Change or remove those references before deleting the path.');
        return null;
      }
      const refusal = PathLinks.secondPartRefusal(current, applied.project);
      if (refusal) { setPartNotice({ ...refusal, refused: true }); return null; }
      setProject(applied.project);
      if (entry.change?.routines) { branchGeneration.current += 1; resetForRoutine(); }
      // Shared-position, folder and library entries keep the current path; project entries show the path they changed.
      if (entry.kind === 'project') showPathAfterProjectChange(applied.project, entry.change.activePathId);
      else if (entry.kind === 'library') keepOpenPath(applied.project);
      return applied.inverse;
    };
    const applyUndoEntryRef = useRef(applyUndoEntry); applyUndoEntryRef.current = applyUndoEntry;
    const scopes = undoScopes(page, doc.id);
    const scopeKey = scopes.join('\n');
    const stepHistory = (direction) => () => {
      if (cancelEdit()) { retireDeletion(); return; }
      if (history[direction](scopeKey.split('\n'), (entry) => applyUndoEntryRef.current(entry))) { retireDeletion(); force((x) => x + 1); }
    };
    const undo = useCallback(stepHistory('undo'), [cancelEdit, history, scopeKey, retireDeletion]);
    const redo = useCallback(stepHistory('redo'), [cancelEdit, history, scopeKey, retireDeletion]);

    const select = useCallback((kind, idx) => {
      commitFocusedDraft();
      setSel(kind ? { kind, idx } : { kind: null, idx: -1 });
    }, []);
    const moveWaypoint = useCallback((i, point) => mutate((path) => moveWaypointTo(path, i, point)), [mutate]);
    const moveHandle = useCallback((i, which, p) => mutate((d) => {
      const w = d.waypoints[i]; const key = which ? 'nextC' : 'prevC'; const other = which ? 'prevC' : 'nextC';
      w[key] = { x: p.x, y: p.y };
      if (!w.stop && i > 0 && i < d.waypoints.length - 1) {
        const ol = Math.hypot(w[other].x - w.x, w[other].y - w.y);
        const ang = Math.atan2(p.y - w.y, p.x - w.x) + Math.PI;
        w[other] = { x: w.x + Math.cos(ang) * ol, y: w.y + Math.sin(ang) * ol };
        w.linked = true; w.corner = false;
      }
      return d;
    }), [mutate]);
    const prepareWaypointInsertion = useCallback((rawPoint, segmentHint, onPath, selectedVisit) => {
      const p = clampWorld(rawPoint);
      const candidate = editablePath(docRef.current);
      const wps = candidate.waypoints, oldCount = wps.length;
      const pts = derived.sample.pts || [];
      const f = selectedVisit && Number.isFinite(selectedVisit.f)
        ? selectedVisit.f
        : (pts.length > 1 ? PM.nearestFraction(p.x, p.y, pts) : 0.5);
      let segment = Number.isInteger(segmentHint) ? segmentHint : (selectedVisit && Number.isInteger(selectedVisit.seg) ? selectedVisit.seg : 0);
      if (!Number.isInteger(segmentHint) && derived.wpFrac && derived.wpFrac.length > 1) {
        for (let i = 0; i < derived.wpFrac.length - 1; i++) {
          if (f >= derived.wpFrac[i] - 1e-6) segment = i;
        }
      }
      segment = Math.max(0, Math.min(oldCount - 2, segment));
      const insertAt = segment + 1;
      const selectedT = selectedVisit && Number.isFinite(selectedVisit.t)
        ? selectedVisit.t
        : (derived.wpFrac && derived.wpFrac.length > segment + 1
          ? (f - derived.wpFrac[segment]) / Math.max(1e-9, derived.wpFrac[segment + 1] - derived.wpFrac[segment])
          : null);
      const nearest = onPath && selectedVisit && selectedVisit.seg === segment && Number.isFinite(selectedVisit.x) && Number.isFinite(selectedVisit.y)
        ? { x: selectedVisit.x, y: selectedVisit.y, t: selectedT, heading: selectedVisit.heading || 0 }
        : (onPath && pts.length > 1 ? PM.nearestPointOnSegment(p, pts, segment) : null);
      const projected = nearest || p;
      const originalType = (wps[segment] && wps[segment].segType) || 'bezier';
      const nw = { x: projected.x, y: projected.y, linked: true, thetaOn: false, theta: 0, stop: false, segType: originalType };
      if (wps[segment] && wps[segment].segmentHeadingMode) nw.segmentHeadingMode = wps[segment].segmentHeadingMode;
      if (wps[segment] && wps[segment].segmentFollowMode) nw.segmentFollowMode = wps[segment].segmentFollowMode;
      if (wps[segment] && wps[segment].segmentLookAt) nw.segmentLookAt = { ...wps[segment].segmentLookAt };
      let previewRequired = false;

      // The original cubic planners can be split exactly with de Casteljau,
      // preserving the authored curve instead of reshaping both neighboring spans.
      if (onPath && originalType === 'bezier' && (plannerId === 'profiledSpline' || plannerId === 'optimizedTrajectory')) {
        const a = wps[segment], b = wps[segment + 1], t = nearest && Number.isFinite(nearest.t) ? Math.max(0.001, Math.min(0.999, nearest.t)) : 0.5;
        if (a && b && a.nextC && b.prevC) {
          const split = PM.splitBezier(a, a.nextC, b.prevC, b, t);
          nw.x = split.point.x; nw.y = split.point.y; nw.prevC = split.left[2]; nw.nextC = split.right[1];
          a.nextC = split.left[1]; b.prevC = split.right[2];
        }
      } else if (onPath && (originalType === 'arc' || originalType === 'clothoid') && nearest) {
        // These segment solvers are endpoint/tangent based. Seed both sides with
        // the measured tangent, then require a preview because adding the joint
        // can make the solver choose a different valid construction.
        const a = wps[segment], b = wps[segment + 1];
        const handle = Math.max(0.15, Math.min(Math.hypot(nw.x - a.x, nw.y - a.y), Math.hypot(b.x - nw.x, b.y - nw.y)) / 3);
        nw.prevC = { x: nw.x - Math.cos(nearest.heading) * handle, y: nw.y - Math.sin(nearest.heading) * handle };
        nw.nextC = { x: nw.x + Math.cos(nearest.heading) * handle, y: nw.y + Math.sin(nearest.heading) * handle };
        previewRequired = true;
      }

      wps.splice(insertAt, 0, nw);
      remapWaypointRanges(candidate, Array.from({ length: oldCount }, (_, index) => index < insertAt ? index : index + 1));
      if (!nw.prevC || !nw.nextC) {
        const hd = PM.autoHandles(wps, insertAt);
        nw.prevC = hd.prevC; nw.nextC = hd.nextC;
      }
      candidate._selAfter = insertAt;
      return { doc: candidate, index: insertAt, previewRequired, segmentType: originalType };
    }, [derived, plannerId]);

    const addWaypoint = useCallback((p, segmentHint, onPath, selectedVisit) => {
      const prepared = prepareWaypointInsertion(p, segmentHint, onPath, selectedVisit);
      if (prepared.previewRequired) {
        const message = 'Splitting this ' + prepared.segmentType + ' may rebuild its geometry. Review the dashed path first.';
        setWaypointPreviewRequest({ ...prepared, plannerId, message });
        return;
      }
      commit(() => prepared.doc);
    }, [commit, plannerId, prepareWaypointInsertion]);
    const appendWaypoint = useCallback((rawPoint) => {
      const point = clampWorld(rawPoint);
      const candidate = editablePath(docRef.current);
      const wps = candidate.waypoints, oldCount = wps.length;
      if (!oldCount) {
        // The first point of an empty (first-use) path: the same waypoint shape a new path starts with.
        wps.push(buildWps([{ x: point.x, y: point.y, theta: 0, segType: 'bezier' }])[0]);
        candidate._selAfter = 0;
        commit(() => candidate);
        return;
      }
      const end = wps[oldCount - 1], before = wps[oldCount - 2] || end, aim = pathLookAt(candidate);
      const dx = point.x - end.x, dy = point.y - end.y, distance = Math.hypot(dx, dy);
      if (distance < 0.05) return;

      const ux = dx / distance, uy = dy / distance;
      const incomingX = end.prevC ? end.x - end.prevC.x : end.x - before.x;
      const incomingY = end.prevC ? end.y - end.prevC.y : end.y - before.y;
      const incomingLength = Math.hypot(incomingX, incomingY);
      const tx = !end.stop && incomingLength > 1e-6 ? incomingX / incomingLength : ux;
      const ty = !end.stop && incomingLength > 1e-6 ? incomingY / incomingLength : uy;
      const handle = Math.max(0.15, distance / 3);
      const segmentType = end.segType || before.segType || 'bezier';
      const endpointJiggle = end.jiggle ? { ...end.jiggle } : null;
      delete end.jiggle;
      end.segType = segmentType;
      // The new segment continues the last one's facing, unless the path looks at a point: then that one (keepLookAt).
      if (before.segmentHeadingMode && !aim) end.segmentHeadingMode = before.segmentHeadingMode;
      else delete end.segmentHeadingMode;
      if (before.segmentFollowMode) end.segmentFollowMode = before.segmentFollowMode;
      else delete end.segmentFollowMode;
      if (before.segmentLookAt && !aim) end.segmentLookAt = { ...before.segmentLookAt };
      else delete end.segmentLookAt;
      end.nextC = { x: end.x + tx * handle, y: end.y + ty * handle };
      if (!end.stop) { end.linked = true; end.corner = false; }

      const next = {
        x: point.x, y: point.y,
        prevC: { x: point.x - ux * handle, y: point.y - uy * handle },
        nextC: { x: point.x + ux * handle, y: point.y + uy * handle },
        linked: true, thetaOn: true, theta: end.theta || 0, stop: false,
      };
      if (endpointJiggle) next.jiggle = endpointJiggle;
      wps.push(next);
      keepLookAt(candidate, aim, end);
      remapWaypointRanges(candidate, Array.from({ length: oldCount }, (_, index) => index));
      candidate._selAfter = oldCount;

      if (segmentType === 'clothoid') {
        const message = 'This join may rebuild the previous turn. Review the dashed path.';
        setWaypointPreviewRequest({ doc: candidate, index: oldCount, plannerId, message, actionLabel: 'Place endpoint', placedTool: 'waypoint' });
        return;
      }
      if (commit(() => candidate)) finishPlacement('waypoint');
    }, [commit, finishPlacement, plannerId]);
    // Jiggle is no longer authored; a saved one can only be removed.
    const removeJiggle = useCallback(() => {
      commit((d) => { delete d.waypoints[d.waypoints.length - 1].jiggle; return d; });
    }, [commit]);
    const applyWaypointPreview = useCallback(() => {
      if (!waypointPreview?.derived) return;
      if (commit(() => waypointPreview.doc) && waypointPreview.placedTool) finishPlacement(waypointPreview.placedTool);
      setWaypointPreviewRequest(null);
    }, [commit, finishPlacement, waypointPreview]);
    useEffect(() => { setWaypointPreviewRequest(null); }, [doc, robot, plannerId]);
    useEffect(() => { if (doc._selAfter != null) { select('wp', doc._selAfter); mutate((d) => { delete d._selAfter; return d; }); } }, [doc._selAfter]);

    const setWp = useCallback((i, patch) => {
      if (!docRef.current.waypoints[i]) return;
      return commit((d) => {
        const w = d.waypoints[i];
        if (patch.x != null || patch.y != null) {
          const { x, y, ...rest } = patch, from = waypointPoint(w);
          moveWaypointTo(d, i, { x: x != null ? x : from.x, y: y != null ? y : from.y });
          patch = rest;
        }
        Object.assign(w, patch);
        if (patch.theta != null && i === 0) setWaypointFacing(d, i, patch.theta);
        return d;
      });
    }, [commit]);
    const setWpPart = useCallback((i, part) => commit((d) => setWaypointPart(d, i, part, projectRef.current.robot)), [commit]);
    /** Links a waypoint where no dialog says what a robot part does: this says why it can't be, or where the part went. */
    const linkWaypoint = (before, pathId, index, targetPathId, targetIndex) => {
      const { refusal, part, point } = PathLinks.linkOutcome(before, pathId, index, targetPathId, targetIndex);
      if (refusal) { setPartNotice({ label: 'Couldn’t link these waypoints', detail: refusal, refused: true }); return before; }
      const next = PathLinks.linkPosition(before, pathId, index, targetPathId, targetIndex, pathLinkId());
      if (next === before) return before;
      if (point) setPartNotice({ label: 'Linked. ' + part + '’s point moved to ' + UnitPrefs.format(point.x, 'm', 2) + ', ' + UnitPrefs.format(point.y, 'm', 2), brief: true,
        detail: 'The robot is at the other waypoint now, and its part came along.' });
      // An unnamed new group gets one name in the same change, so both points show it and one Undo removes it.
      return PathLinks.nameNewSharedPoint(next, pathId, index);
    };
    const setWaypointPositionLink = (index, target) => {
      const before = materializeProject();
      finishEdit();
      const next = target ? linkWaypoint(before, doc.id, index, target.pathId, target.index) : PathLinks.unlinkPosition(before, doc.id, index);
      return commitWaypointProject(before, next) ? 'applied' : 'unchanged';
    };
    const openPointLinks = (pathId, index) => {
      if (!flushProjectDraft()) return;
      finishEdit();
      const path = projectRef.current.paths.find(path => path.id === pathId);
      if (path) setPointLinks({ pathId, index: index ?? Math.max(0, path.waypoints.length - 1), origin: document.activeElement });
    };
    const closePointLinks = () => {
      const origin = pointLinks?.origin;
      flushSync(() => setPointLinks(null));
      // Unlinking re-renders the entry while the dialog is open; its replacement keeps the id.
      const replacement = !origin?.isConnected && origin?.id ? document.getElementById(origin.id) : null;
      if (origin?.isConnected) focusIfAvailable(origin);
      else if (replacement) focusIfAvailable(replacement);
      else focusIfAvailable([...document.querySelectorAll('[data-library-item]')].find(row => row.dataset.libraryItem === pointLinks?.pathId));
    };
    const applyPointLink = (pathId, index, target) => {
      const before = materializeProject();
      if (!before.paths.find(path => path.id === pathId)?.waypoints[index]
        || target && !before.paths.find(path => path.id === target.pathId)?.waypoints[target.index]) return 'unchanged';
      let next = target ? PathLinks.linkPosition(before, pathId, index, target.pathId, target.index, pathLinkId())
        : PathLinks.unlinkPosition(before, pathId, index);
      if (target && next !== before) next = PathLinks.nameNewSharedPoint(next, pathId, index);
      return commitProjectChange(before, next, pathId === docRef.current.id ? pathScope(pathId) : PROJECT_SCOPE) ? 'applied' : 'unchanged';
    };
    // Shared-position edits belong to the active path; deletions, library links, and applied
    // proposals are project-wide. Both restore only what they changed.
    const commitProjectChange = (before, edited, scope = PROJECT_SCOPE, { wholePathTransform = false } = {}) => {
      if (edited === before) return;
      // A linked or unlinked added waypoint is an edit to it, as in writeEdit.
      // A new path, such as a duplicate, keeps its flags.
      const next = PathLinks.settle({ ...edited, paths: edited.paths.map((path) => {
        const prior = before.paths.find((item) => item.id === path.id);
        return !wholePathTransform && prior && prior !== path ? settleOptimizerWaypoints(prior, path) : path;
      }) });
      const entry = recordUndo({ scope, kind: scope === PROJECT_SCOPE ? 'project' : 'waypoints', ...captureProjectChange(before, next, docRef.current?.id ?? null) });
      projectRef.current = next; setProject(next);
      return entry;
    };
    const commitWaypointProject = (before, next) => commitProjectChange(before, next, pathScope(docRef.current.id));
    const flipPlanning = useMemo(() => FinalPlanning.create(), []);
    const flipOwner = useRef(null);
    const [flipRequest, setFlipRequest] = useState(null);
    const closeFlip = useCallback(() => {
      flipOwner.current?.job?.cancel();
      flipOwner.current = null;
      setFlipRequest(null);
    }, []);
    useEffect(() => {
      closeFlip();
      return () => flipOwner.current?.job?.cancel();
    }, [closeFlip, page, projectKey, doc.id]);
    const openFlip = (event) => {
      if (!preflightDeletion()) return;
      event.currentTarget.focus({ preventScroll: true });
      const request = { id: docRef.current.id, epoch: documentEpoch.current, origin: event.currentTarget, job: null };
      flipOwner.current = request;
      setFlipRequest(request);
    };
    const applyFlip = async ({ direction, copyName }) => {
      const request = flipOwner.current;
      if (!request || request.job || request.epoch !== documentEpoch.current || projectTransitionRef.current) return;
      const before = projectRef.current;
      const index = before.paths.findIndex(path => path.id === request.id), source = before.paths[index];
      if (!source || docRef.current.id !== request.id) return 'Open Flip from the path you want to change.';
      const copy = copyName !== null;
      const name = copyName?.trim();
      if (!copy && linkedPathIds(before, source.id).length > 1) return 'This path shares waypoints with another path. Create a copy or unlink the shared waypoints.';
      if (copy && !name) return 'Enter a name for the new path.';
      if (copy && uniqueItemName(before.paths, name) !== name) return 'A path with that name already exists.';
      const path = copy ? copyPathsForFlip([source], [name])[0] : source;
      request.job = flipPlanning.request({ mode: 'flip', path, direction, copy, robot: before.robot, field: before.field },
        { deadline: 'hard', failureNote: 'The path was not changed.' });
      const result = await request.job.promise;
      request.job = null;
      if (flipOwner.current !== request) return;
      if (projectRef.current !== before || request.epoch !== documentEpoch.current || projectTransitionRef.current || docRef.current.id !== source.id) {
        return 'The project changed while flipping. Review the path and try again.';
      }
      if (result.status !== 'success') return result.error?.message || result.fallbackReason;
      const paths = before.paths.slice();
      paths.splice(copy ? index + 1 : index, copy ? 0 : 1, result.value);
      commitProjectChange(before, { ...before, paths }, copy ? PROJECT_SCOPE : pathScope(source.id), { wholePathTransform: true });
      closeFlip();
      if (copy) {
        resetForPath(index + 1);
        requestAnimationFrame(() => {
          if (!request.origin.isConnected && document.activeElement === document.body) focusIfAvailable(document.querySelector('.field-flip'));
        });
      }
      playbackStore.reset(); routinePlaybackStore.reset();
      setComparison(null);
    };
    const toggleTheta = useCallback((i, on) => commit((d) => { d.waypoints[i].thetaOn = on; return d; }), [commit]);
    const setHandleLen = useCallback((i, key, len) => commit((d) => { const w = d.waypoints[i]; const a = Math.atan2(w[key].y - w.y, w[key].x - w.x); w[key] = { x: w.x + Math.cos(a) * len, y: w.y + Math.sin(a) * len }; return d; }), [commit]);
    const setHandleDir = useCallback((i, key, deg) => commit((d) => setTangentDirection(d, i, key, deg)), [commit]);
    // Resolve the owning draft before field, timeline or inspector deletion. Invalid drafts
    // retain their owner; a valid draft renders before the deletion reads the path.
    const deleteFeature = useCallback((remove) => {
      if (!preflightDeletion()) return false;
      if (!commit(remove)) return false;
      select(null, -1);
      return true;
    }, [preflightDeletion, commit, select]);
    const delWp = useCallback((i) => deleteFeature((d) => removeWaypoint(d, i)), [deleteFeature]);

    const enableTargetsAtFraction = (d, f) => {
      if (d.waypoints.length < 2) return;
      const fractions = derived.wpFrac || PM.waypointFracs(d, derived.sample);
      let segment = 0;
      for (let i = 0; i < d.waypoints.length - 1; i++) {
        if (f >= (fractions[i] || 0) - 1e-6) segment = i;
      }
      segment = Math.max(0, Math.min(d.waypoints.length - 2, segment));
      d.waypoints[segment].segmentHeadingMode = 'targets';
    };
    const addTargetAt = useCallback((p, visitFraction) => commit((d) => {
      const pts = derived.sample.pts;
      const f = Number.isFinite(visitFraction) ? visitFraction : (pts.length > 1 ? PM.nearestFraction(p.x, p.y, pts) : 0.5);
      const deg = pts.length > 1 ? PM.pointAtFraction(f, pts).heading * 180 / Math.PI : 0;
      d.targets.push({ f, deg });
      enableTargetsAtFraction(d, f);
      d._selT = d.targets.length - 1;
      return d;
    }), [commit, derived]);
    // A placed command opens its search once (transient; neither document nor history). The id is made once, outside the commit.
    const [commandPick, setCommandPick] = useState(null);
    const commandPickSeq = useRef(0);
    const addMarkerAt = useCallback((p, visitFraction) => {
      const id = markerId();
      commit((d) => { const f = Number.isFinite(visitFraction) ? visitFraction : (derived.sample.pts.length > 1 ? PM.nearestFraction(p.x, p.y, derived.sample.pts) : 0.5); d.markers.push({ id, f, name: 'event' + (d.markers.length + 1), cmd: 'none', group: 'sequential' }); d._selM = d.markers.length - 1; return d; });
      setCommandPick(commandPickRequest(++commandPickSeq.current, { catalog: robotProjectState.catalog, status: robotProjectState.status, documentKey: projectKey, pathId: doc.id, markerId: id }));
    }, [commit, derived, robotProjectState.catalog, robotProjectState.status, projectKey, doc.id]);
    useEffect(() => { if (doc._selT != null) { select('rt', doc._selT); mutate((d) => { delete d._selT; return d; }); } }, [doc._selT]);
    useEffect(() => { if (doc._selM != null) { select('em', doc._selM); mutate((d) => { delete d._selM; return d; }); } }, [doc._selM]);
    // After the selection effect above: the chooser reads the request at mount in the render that selects its marker.
    useEffect(() => {
      if (retireCommandPick(commandPick, { projectKey, docId: doc.id, markers: doc.markers, sel, selPending: doc._selM != null })) setCommandPick(clearCommandPick(commandPick.token));
    }, [commandPick, sel, doc.id, doc.markers, doc._selM, projectKey]);

    const moveTargetTo = useCallback((i, p, visitFraction) => mutate((d) => { const t = d.targets[i]; if (!t) return d; const f = Number.isFinite(visitFraction) ? visitFraction : PM.nearestFraction(p.x, p.y, derived.sample.pts); t.f = f; if (t.anchor === 'dist') t.d = +(f * (derived.sample.length || 0)).toFixed(3); return d; }), [mutate, derived]);
    const rotateTargetTo = useCallback((i, p, snap) => mutate((d) => {
      const target = d.targets[i]; if (!target) return d;
      const f = PM.featureFraction(target, derived.sample);
      const center = PM.pointAtFraction(f, derived.sample.pts);
      let deg = Math.atan2(p.y - center.y, p.x - center.x) * 180 / Math.PI;
      if (snap) deg = Math.round(deg / 15) * 15;
      target.deg = Math.round(deg * 10) / 10;
      return d;
    }), [mutate, derived]);
    const moveMarkerTo = useCallback((i, p, visitFraction) => mutate((d) => { const m = d.markers[i]; if (!m) return d; const f = Number.isFinite(visitFraction) ? visitFraction : PM.nearestFraction(p.x, p.y, derived.sample.pts); m.f = f; if (m.anchor === 'dist') m.d = +(f * (derived.sample.length || 0)).toFixed(3); return d; }), [mutate, derived]);
    const setFeature = (items, i, patch) => { const item = items[i]; if (!item) return; if (patch.anchor) { const f = PM.featureFraction(item, derived.sample); item.f = f; if (patch.anchor === 'dist') item.d = f * (derived.sample.length || 0); else delete item.d; } Object.assign(item, patch); };
    const setTarget = useCallback((i, patch) => commit((d) => { setFeature(d.targets, i, patch); return d; }), [commit, derived]);
    const delTarget = useCallback((i) => deleteFeature((d) => { d.targets.splice(i, 1); return d; }), [deleteFeature]);
    const setMarker = useCallback((i, patch) => commit((d) => { setFeature(d.markers, i, patch); return d; }), [commit, derived]);
    const delMarker = useCallback((i) => deleteFeature((d) => { d.markers.splice(i, 1); return d; }), [deleteFeature]);

    const addRange = useCallback((f0, f1) => commit((d) => {
      if (!d.ranges) d.ranges = [];
      const a = Math.max(0, Math.min(f0, f1)), b = Math.min(1, Math.max(f0, f1));
      d.ranges.push({ f0: a, f1: b, anchor: 'param' });
      d._selR = d.ranges.length - 1; return d;
    }), [commit]);
    const setRange = useCallback((i, patch) => commit((d) => {
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete d.ranges[i][key];
        else d.ranges[i][key] = value;
      }
      return d;
    }), [commit]);
    const localRangeEndpoint = (fraction, fractions) => {
      const f = Math.max(0, Math.min(1, fraction));
      let segment = Math.max(0, fractions.length - 2);
      for (let i = 0; i < fractions.length - 1; i++) {
        if (f <= fractions[i + 1] + 1e-9) { segment = i; break; }
      }
      const lo = fractions[segment] || 0, hi = fractions[segment + 1] != null ? fractions[segment + 1] : lo;
      return { waypoint: segment, local: hi > lo ? Math.max(0, Math.min(1, (f - lo) / (hi - lo))) : 0 };
    };
    const setRangeAnchor = useCallback((i, anchor) => commit((d) => {
      const range = d.ranges[i]; if (!range) return d;
      const effective = (derived.effRanges && derived.effRanges[i]) || range;
      const f0 = effective.f0 || 0, f1 = effective.f1 || 0;
      range.f0 = f0; range.f1 = f1; range.anchor = anchor;
      if (anchor === 'dist') {
        const length = derived.sample.length || 0;
        range.d0 = f0 * length; range.d1 = f1 * length;
        delete range.w0; delete range.w1; delete range.t0; delete range.t1;
      } else if (anchor === 'wp') {
        const fractions = PM.waypointFracs(d, derived.sample);
        const start = localRangeEndpoint(f0, fractions), end = localRangeEndpoint(f1, fractions);
        range.w0 = start.waypoint; range.t0 = start.local; range.w1 = end.waypoint; range.t1 = end.local;
        delete range.d0; delete range.d1;
      } else {
        delete range.d0; delete range.d1; delete range.w0; delete range.w1; delete range.t0; delete range.t1;
      }
      return d;
    }), [commit, derived]);
    const delRange = useCallback((i) => deleteFeature((d) => { d.ranges.splice(i, 1); return d; }), [deleteFeature]);
    // Moves one zone end in its own anchor: distance, waypoint-local, or path fraction.
    const placeRangeEnd = (d, i, which, f) => {
      const rg = d.ranges[i]; if (!rg) return d;
      const key = which ? 'f1' : 'f0'; const cf = Math.max(0, Math.min(1, f));
      const len = derived.sample.length || 1;
      if (rg.anchor === 'dist') { rg[which ? 'd1' : 'd0'] = +(cf * len).toFixed(2); }
      else if (rg.anchor === 'wp') {
        const wf = PM.waypointFracs(d, derived.sample);
        const local = localRangeEndpoint(cf, wf);
        rg[which ? 'w1' : 'w0'] = local.waypoint; rg[which ? 't1' : 't0'] = local.local;
      }
      else { rg[key] = cf; }
      return d;
    };
    const moveRangeHandle = useCallback((i, which, f) => mutate((d) => placeRangeEnd(d, i, which, f)), [mutate, derived]);
    const setRangeEnd = useCallback((i, which, f) => {
      const source = docRef.current;
      if (!source.ranges[i]) return;
      const next = placeRangeEnd(editablePath(source), i, which, f);
      // Compare the authored endpoint after anchor conversion and rounding.
      if (JSON.stringify(next.ranges[i]) === JSON.stringify(source.ranges[i])) return;
      commit(() => next);
    }, [commit, derived]);
    const addRangeAt = useCallback((f) => addRange(Math.max(0, f - 0.08), Math.min(1, f + 0.08)), [addRange]);
    const addSlowZone = useCallback((f0, f1, maxVel) => commit((d) => {
      if (!d.ranges) d.ranges = [];
      d.ranges.push({ f0, f1, anchor: 'param', maxVel, name: 'Slow' });
      d._selR = d.ranges.length - 1; return d;
    }), [commit]);
    useEffect(() => { if (doc._selR != null) { select('cr', doc._selR); mutate((d) => { delete d._selR; return d; }); } }, [doc._selR]);

    // Typing a limit fixes it: a limit that followed the robot's max or safer default stops following. A paired value
    // (braking with acceleration) belongs to its follow key.
    const setConstraint = useCallback((patch) => commit((d) => {
      Object.assign(d.constraints, patch);
      const typed = new Set(Object.keys(patch).map((key) => key === 'maxDecel' ? 'maxAccel' : key === 'maxAngDecel' ? 'maxAngAccel' : key));
      const keptMax = (d.constraints.followRobotMax || []).filter((key) => !typed.has(key));
      if (keptMax.length) d.constraints.followRobotMax = keptMax; else delete d.constraints.followRobotMax;
      const keptDefault = (d.constraints.followRobotDefault || []).filter((key) => !typed.has(key));
      if (keptDefault.length) d.constraints.followRobotDefault = keptDefault; else delete d.constraints.followRobotDefault;
      return d;
    }), [commit]);
    const [maxAllEpoch, setMaxAllEpoch] = useState(0);
    // Following stores nothing new; stopping keeps the robot's current max as the fixed value (one Undo step either way).
    const setFollowMax = useCallback((key, on) => commit((d) => { d.constraints = setFollowRobotMax(d.constraints, key, on, PM.limitCeilings(projectRef.current.robot, d)); return d; }), [commit]);
    const setFollowAllMax = useCallback((on) => {
      setMaxAllEpoch((n) => n + 1);
      commit((d) => { d.constraints = setFollowAllRobotMax(d.constraints, on, PM.limitCeilings(projectRef.current.robot, d)); return d; });
    }, [commit]);
    const setDoc = useCallback((patch) => commit((d) => Object.assign(d, patch)), [commit]);
    const setRobot = useCallback((patch) => {
      setProject((pr) => ({ ...pr, robot: { ...pr.robot, ...patch } }));
    }, []);
    // The project's robots. Switching, adding, renaming and removing are plain project changes, like robot edits;
    // switching back restores a robot exactly, so applied optimizations made for it match again.
    const robots = useMemo(() => projectRobots(project), [project.robot, project.robots, project.activeRobotId]);
    // A project saved before robot lists has one robot that uses this computer's current connection. The first robot
    // action that creates the list gives that robot this connection as its own address, since from then on every robot
    // connects only through its own address.
    const pairingRef = useRef(null); pairingRef.current = pushController.pairing;
    const withList = (current) => {
      const endpoint = pairingRef.current?.endpoint;
      const next = !current.robots && endpoint && !SERVED_BY_ROBOT ? setRobotConnection(current, endpoint) : current;
      // The single robot's card id stands in for the id the list just gave it. Without a list, the card id still works.
      return { project: next, idOf: (id) => !current.robots && next.robots ? next.activeRobotId : id };
    };
    const robotActions = useMemo(() => ({
      onSelectRobot: (id) => setProject((pr) => selectRobot(pr, id)),
      // Returns the new robot's id so its card can open the name for editing.
      onAddRobot: () => { const next = addRobot(withList(projectRef.current).project, 'New robot'); projectRef.current = next; setProject(next); return next.activeRobotId; },
      onDuplicateRobot: (id) => {
        const { project: base, idOf } = withList(projectRef.current), problem = duplicateRobotProblem(base, idOf(id));
        if (problem) { alert(problem); return null; }
        const next = duplicateRobot(base, idOf(id)); projectRef.current = next; setProject(next); return next.activeRobotId;
      },
      onRenameRobot: (id, name) => setProject((pr) => { const { project: base, idOf } = withList(pr); return renameRobot(base, idOf(id), name); }),
      onRemoveRobot: (id) => setProject((pr) => removeRobot(pr, id)),
    }), []);
    // The selected robot's address is the active connection. A listed robot without one has none, so Push asks for its
    // address; only a project without a list falls back to this computer's current connection. Each request is made
    // once, so a host that answers with its own address (SystemCore keeps its own host) cannot loop, and a request
    // waits while the connection is busy.
    const listed = Boolean(project.robots?.length);
    const selectedConnection = SERVED_BY_ROBOT ? undefined : robots.find((item) => item.selected)?.connection;
    const selectedEndpointKey = SERVED_BY_ROBOT ? null : selectedConnection ? JSON.stringify(selectedConnection) : listed ? 'none' : null;
    // Saving the same address again counts as a new selection, so it also recovers from a switch that failed.
    const endpointSelection = useMemo(() => ({ key: selectedEndpointKey }), [projectKey, project.activeRobotId, selectedEndpointKey, savedEndpoint]);
    const requestedEndpoint = useRef(selectedEndpointKey === null ? endpointSelection : null);
    const [appliedEndpoint, setAppliedEndpoint] = useState(null);
    const activeEndpoint = pushController.pairing?.endpoint;
    useEffect(() => {
      if (SERVED_BY_ROBOT || pushController.busy || requestedEndpoint.current === endpointSelection) return;
      const previousKey = requestedEndpoint.current?.key;
      requestedEndpoint.current = endpointSelection;
      const apply = async () => {
        let applied = true;
        if (!selectedEndpointKey) { if (previousKey) await pushController.useEndpoint?.(undefined); }
        else if (selectedEndpointKey === 'none') { if (activeEndpoint) await pushController.useEndpoint?.(null); }
        else if (JSON.stringify(activeEndpoint ?? null) !== selectedEndpointKey) applied = await pushController.useEndpoint?.(selectedConnection);
        if (applied && requestedEndpoint.current === endpointSelection) setAppliedEndpoint(endpointSelection);
      };
      void apply();
    }, [endpointSelection, pushController.busy, activeEndpoint]);
    const [deployTarget, setDeployTarget] = useState(null);
    // Saving replaces the context with an equal one, which is no reason to write the deploy target again.
    const deployContextKey = JSON.stringify(sessionContext.current);
    const { bookmarkId: deployBookmark, operation: robotCodeOperation, status: robotCodeStatus } = robotProjectState;
    // Without a robot list, only an address saved in this project says which robot it is for.
    const deployConnection = listed ? selectedConnection : savedEndpoint?.projectKey === projectKey ? savedEndpoint.endpoint : undefined;
    const deployEndpoint = deployTargetEndpoint(pushController.busy || Boolean(robotCodeOperation), endpointSelection, appliedEndpoint, deployConnection, activeEndpoint);
    useEffect(() => {
      const update = window.bordeauxAPI?.syncSystemcoreDeployTarget;
      if (SERVED_BY_ROBOT || typeof update !== 'function') return;
      // The link outlives a failed command refresh ('stale', or 'error' without a catalog). Main checks that it exists.
      if (!sessionContext.current || !['ready', 'stale', 'error'].includes(robotCodeStatus)) { setDeployTarget(null); return; }
      let current = true;
      update(sessionContext.current, deployEndpoint).then((value) => { if (current) setDeployTarget(value); }, () => {
        if (current) setDeployTarget({ problem: 'Couldn’t read the LabVIEW deploy target.' });
      });
      return () => { current = false; };
    }, [deployContextKey, deployBookmark, robotCodeStatus, robotCodeOperation, endpointSelection, deployEndpoint]);

    const addTargetMid = useCallback(() => commit((d) => {
      const pts = derived.sample.pts;
      const deg = pts.length > 1 ? PM.pointAtFraction(0.5, pts).heading * 180 / Math.PI : 0;
      d.targets.push({ f: 0.5, deg });
      enableTargetsAtFraction(d, 0.5);
      d._selT = d.targets.length - 1;
      return d;
    }), [commit, derived]);
    const addMarkerMid = useCallback(() => commit((d) => { d.markers.push({ id: markerId(), f: 0.5, name: 'event' + (d.markers.length + 1), cmd: 'none', group: 'sequential' }); d._selM = d.markers.length - 1; return d; }), [commit]);
    const addRangeMid = useCallback(() => addRange(0.35, 0.6), [addRange]);

    const setSegMeta = useCallback((i, patch) => commit((d) => { Object.assign(d.waypoints[i], patch); return d; }), [commit]);
    const setSegmentHeadingMode = useCallback((i, mode) => commit((d) => {
      const w = d.waypoints[i], next = d.waypoints[i + 1], aim = pathLookAt(d);
      // Back to looking at a point, on a path that has one, means that one.
      if (mode === 'lookAt' && w.segmentHeadingMode !== 'lookAt' && aim) w.segmentLookAt = { ...aim.point };
      if (mode === 'inherit') delete w.segmentHeadingMode;
      else w.segmentHeadingMode = mode;
      if (mode === 'lookAt' && !w.segmentLookAt && next) {
        const dx = next.x - w.x, dy = next.y - w.y, length = Math.hypot(dx, dy) || 1;
        w.segmentLookAt = clampWorld({ x: (w.x + next.x) / 2 - dy / length * 1.25, y: (w.y + next.y) / 2 + dx / length * 1.25 });
      }
      return d;
    }), [commit]);
    const setSegmentLookAt = useCallback((i, patch) => commit((d) => {
      const w = d.waypoints[i]; if (!w) return d;
      w.segmentLookAt = clampWorld({ x: patch.x != null ? patch.x : w.segmentLookAt.x, y: patch.y != null ? patch.y : w.segmentLookAt.y });
      return d;
    }), [commit]);
    const moveSegmentLookAt = useCallback((i, point) => mutate((d) => {
      const w = d.waypoints[i]; if (w) w.segmentLookAt = clampWorld(point); return d;
    }), [mutate]);
    const setStop = useCallback((i, on) => commit((d) => { const w = d.waypoints[i]; w.stop = on; if (on) { w.linked = false; } else { alignWaypointHandles(w); delete w.wait; delete w.turnInPlace; } return d; }), [commit]);
    const setWait = useCallback((i, sec) => commit((d) => { d.waypoints[i].wait = Math.max(0, sec); return d; }), [commit]);
    const setTurnInPlace = useCallback((i, on) => commit((d) => {
      const w = d.waypoints[i]; if (!w) return d;
      if (!on) delete w.turnInPlace;
      else {
        const sampleIndex = Math.max(0, ((derived.wpIdx && derived.wpIdx[i]) || 0) - (i > 0 ? 1 : 0));
        const arrival = derived.metrics && derived.metrics.head ? derived.metrics.head[sampleIndex] * 180 / Math.PI : (w.theta || 0);
        const headingDeg = Math.round(arrival + 90);
        w.turnInPlace = { headingDeg, direction: 'shortest' };
        w.stop = true; w.linked = false;
        if (i < d.waypoints.length - 1) { w.theta = headingDeg; w.thetaOn = true; w.segmentHeadingMode = 'manual'; }
      }
      return d;
    }), [commit, derived]);
    const setTurnInPlaceMeta = useCallback((i, patch) => commit((d) => {
      const w = d.waypoints[i]; if (!w || !w.turnInPlace) return d;
      Object.assign(w.turnInPlace, patch);
      if (patch.headingDeg != null && i < d.waypoints.length - 1) { w.theta = patch.headingDeg; w.thetaOn = true; w.segmentHeadingMode = 'manual'; }
      return d;
    }), [commit]);
    // Choosing "Look at a point" asks for the point first; the path changes once it is picked.
    const setHeadingMode = useCallback((m) => {
      if (m === 'lookAt') { select(null, -1); setTool('lookAt'); return; }
      finishPlacement('lookAt');
      const path = docRef.current;
      if (pathLookAt(path) || (path.headingMode || 'targets') !== m) commit((d) => setPathFacing(d, m));
    }, [commit, select, finishPlacement]);
    const lookAt = useCallback((point) => {
      const path = docRef.current;
      finishPlacement('lookAt'); select(null, -1);
      if (path.waypoints.length < 2) return;
      let replaced = null;
      commit((d) => { replaced = lookAtPath(d, point); return d; });
      setLookAtReplaced(replaced.segments || replaced.turns ? { ...replaced, entry: history.peekUndo(scopeKey.split('\n')) } : null);
    }, [commit, select, finishPlacement, history, scopeKey]);
    const pickLookAt = useCallback((point) => lookAt(pickedLookAt(point)), [lookAt]);
    const clearLookAt = useCallback(() => commit((d) => setPathFacing(d, d.headingMode || 'targets')), [commit]);
    const movePathLookAt = useCallback((segments, point) => mutate((d) => moveLookAt(d, segments, draggedLookAt(point))), [mutate]);
    const setPathLookAt = useCallback((patch) => {
      const aim = pathLookAt(docRef.current);
      if (aim) commit((d) => moveLookAt(d, aim.segments, { ...aim.point, ...patch }));
    }, [commit]);
    const toggleDriveBackward = useCallback(() => commit((d) => { d.driveBackward = !d.driveBackward; return d; }), [commit]);
    // Reordering lives with the full inspector now that the plan page has no outline list.
    const moveWpOrder = useCallback((i, direction) => {
      const target = i + direction;
      if (target < 0 || target >= docRef.current.waypoints.length) return;
      if (commit((d) => reorderWaypoint(d, i, target), true)) select('wp', target);
    }, [commit, select]);
    const nudgeWp = useCallback((i, dx, dy) => commit((path) => {
      const waypoint = path.waypoints[i];
      if (!waypoint) return path;
      const point = waypointPoint(waypoint);
      return moveWaypointTo(path, i, { x: point.x + dx, y: point.y + dy });
    }), [commit]);
    const nudgeFrac = useCallback((kind, i, df) => commit((d) => {
      const arr = kind === 'rt' ? d.targets : d.markers; const item = arr[i]; if (!item) return d;
      const f = Math.max(0, Math.min(1, PM.featureFraction(item, derived.sample) + df));
      item.f = f; if (item.anchor === 'dist') item.d = +(f * (derived.sample.length || 0)).toFixed(3);
      return d;
    }), [commit, derived]);
    const setWaypointHeading = useCallback((i, deg) => mutate((d) => setWaypointFacing(d, i, deg)), [mutate]);
    // `manualSegment` also takes that segment's heading by hand, in the same edit.
    const faceWaypoint = useCallback((i, mode, manualSegment) => {
      const { waypoints } = docRef.current;
      if (!waypoints[i] || (mode === 'next' && !waypoints[i + 1]) || (mode === 'prev' && !waypoints[i - 1])) return;
      return commit((d) => {
        const w = d.waypoints[i]; let deg = w.theta || 0;
        if (mode === 'next' && d.waypoints[i + 1]) { const t = d.waypoints[i + 1]; deg = Math.atan2(t.y - w.y, t.x - w.x) * 180 / Math.PI; }
        else if (mode === 'prev' && d.waypoints[i - 1]) { const t = d.waypoints[i - 1]; deg = Math.atan2(t.y - w.y, t.x - w.x) * 180 / Math.PI; }
        else if (mode === 'tangent') { const idx = (derived.wpIdx && derived.wpIdx[i]) || 0; const p = derived.sample.pts[idx]; if (p) deg = (p.heading || 0) * 180 / Math.PI; }
        if (d.waypoints[manualSegment]) d.waypoints[manualSegment].segmentHeadingMode = 'manual';
        return setWaypointFacing(d, i, mode === 'tangent' ? deg : deg - facingOffsetDeg(d, i));
      });
    }, [commit, derived]);
    const headingMenu = useCallback((i, x, y, returnFocus) => {
      setHeadMenu({ x, y, returnFocus, items: [
        { label: 'Face next waypoint', icon: 'compass', disabled: !docRef.current.waypoints[i + 1], onClick: () => faceWaypoint(i, 'next') },
        { label: 'Face previous waypoint', icon: 'compass', disabled: !docRef.current.waypoints[i - 1], onClick: () => faceWaypoint(i, 'prev') },
        { label: 'Align to path tangent', icon: 'route', onClick: () => faceWaypoint(i, 'tangent') },
        { sep: true },
        { label: 'Type exact angle\u2026', icon: 'compass', onClick: () => { setOptimizationOpen(false); setComparison(null); setInspectorOpen(true); select('wp', i); } },
      ] });
    }, [faceWaypoint, select]);
    const duplicateWp = useCallback((i) => commit((d) => duplicateWaypoint(d, i)), [commit]);
    const reversePath = useCallback(() => reverseDistance == null || docRef.current.waypoints.length < 2 ? undefined : commit((path) => { reversePathDraft(path); return PM.reversePathAnchors(path, reverseDistance); }, true), [commit, reverseDistance]);
    const reorderWp = useCallback((from, to) => commit((d) => reorderWaypoint(d, from, to), true), [commit]);
    const insertWp = useCallback((i) => {
      const pts = derived.sample.pts;
      if (!pts || pts.length < 2) return;
      const lo = derived.wpFrac && Number.isFinite(derived.wpFrac[i]) ? derived.wpFrac[i] : i / Math.max(1, doc.waypoints.length - 1);
      const hi = derived.wpFrac && Number.isFinite(derived.wpFrac[i + 1]) ? derived.wpFrac[i + 1] : (i + 1) / Math.max(1, doc.waypoints.length - 1);
      addWaypoint(PM.pointAtFraction((lo + hi) / 2, pts), i, true);
    }, [addWaypoint, derived, doc.waypoints.length]);
    const inspActions = { setFollowMax, setFollowAllMax, followFor: (key) => ({ on: (doc.constraints.followRobotMax || []).includes(key), defaulted: (doc.constraints.followRobotDefault || []).includes(key), set: (on) => setFollowMax(key, on), reset: maxAllEpoch, robotName: robots.find((item) => item.selected)?.name }), setWp, setWpPart, toggleTheta, setHandleLen, setHandleDir, delWp, setTarget, delTarget, setMarker, delMarker, setRange, setRangeAnchor, delRange, setConstraint, setDoc, select, setTool,
      addTargetMid, addMarkerMid, addRangeMid,
      setSegMeta, setSegmentHeadingMode, setSegmentLookAt, removeJiggle, faceWaypoint, duplicateWp, reversePath, canReversePath: reverseDistance != null && doc.waypoints.length >= 2, reorderWp, insertWp,
      setStop, setWait, setTurnInPlace, setTurnInPlaceMeta, setHeadingMode, lookAt, setPathLookAt, toggleDriveBackward, moveWpOrder,
      openInspector };
    const fieldActions = { addWaypoint, appendWaypoint, moveWaypoint, moveHandle, moveTargetTo, rotateTargetTo, moveMarkerTo, moveRangeHandle, beginEdit, finishEdit, cancelEdit,
      addTargetAt: (point, fraction) => { addTargetAt(point, fraction); finishPlacement('rotation'); },
      addMarkerAt: (point, fraction) => { addMarkerAt(point, fraction); finishPlacement('marker'); },
      addRange: (start, end) => { addRange(start, end); finishPlacement('range'); },
      setWaypointHeading, moveSegmentLookAt, movePathLookAt, pickLookAt, clearLookAt, headingMenu, faceWaypoint, delWp, delTarget, delMarker, delRange,
      openInspector,
      select };

    const uniquePathName = (base) => uniqueItemName(project.paths, base);
    // Path history stays with its path; switching only changes which scope Undo applies to.
    const resetForPath = (i) => {
      if (page !== 'plan') retireDeletion(true);
      commitFocusedDraft();
      finishEdit();
      routinePlaybackStore.reset();
      setActiveIdx(i); setSel({ kind: null, idx: -1 }); playbackStore.reset();
      setPage('plan');
    };
    const updatePathLibrary = (update) => {
      finishEdit();
      setProject(update);
    };
    const addPath = (folderId) => {
      finishEdit();
      const name = uniquePathName('New path'), index = project.paths.length;
      const path = blankPath(name, robot); if (folderId) path.folderId = folderId;
      setProject((pr) => ({ ...pr, paths: [...pr.paths, path] })); resetForPath(index);
      return { index, name, id: path.id, folderId: path.folderId };
    };
    const appendPath = (sourceId) => {
      const paths = materializeProject().paths;
      const source = sourceId ? paths.find((path) => path.id === sourceId) : paths[activeIdx]; if (!source?.waypoints.length) return null;
      finishEdit();
      const name = uniquePathName('New path'), index = project.paths.length, path = blankPath(name, robot);
      const start = source.waypoints[source.waypoints.length - 1], theta = endFacingDeg(source, robot, libraryDurations.plannedEnd(source)), angle = (start.theta || 0) * Math.PI / 180;
      let end = clampWorld({ x: start.x + Math.cos(angle) * 2.8, y: start.y + Math.sin(angle) * 2.8 });
      if (Math.hypot(end.x - start.x, end.y - start.y) < 0.75) {
        const towardCenter = Math.atan2(-start.y, -start.x);
        end = clampWorld({ x: start.x + Math.cos(towardCenter) * 2.8, y: start.y + Math.sin(towardCenter) * 2.8 });
      }
      path.waypoints = buildWps([{ x: start.x, y: start.y, theta }, { x: end.x, y: end.y, theta }]);
      if (source.folderId) path.folderId = source.folderId;
      const link = { id: pathLinkId(), fromPathId: source.id, toPathId: path.id };
      setProject((pr) => ({ ...pr, paths: [...pr.paths, path], pathLinks: [...(pr.pathLinks || []).filter((item) => item.fromPathId !== source.id), link] }));
      resetForPath(index); return { index, name, id: path.id, folderId: path.folderId };
    };
    const dupPath = (i) => {
      const source = materializeProject().paths[i]; if (!source) return null;
      finishEdit();
      const name = uniquePathName(source.name + ' copy'), index = i + 1;
      const cp = duplicatePathForLibrary(source, name);
      setProject((pr) => { const paths = pr.paths.slice(); paths.splice(index, 0, cp); return { ...pr, paths }; });
      if (cp.waypoints.some((waypoint, at) => waypoint.positionLink !== source.waypoints[at].positionLink)) setPartNotice({ label: 'The copy isn’t linked where it has a robot part',
        detail: 'A linked spot holds one robot part, and “' + source.name + '” already has one there. “' + name + '” keeps its own part on the same point.' });
      resetForPath(index); return { index, name, id: cp.id, folderId: cp.folderId };
    };
    // Deletes one or several paths as one undoable change. Paths used by routines are refused before anything changes.
    const delPaths = (ids) => {
      if (!preflightDeletion()) return false;
      const before = projectRef.current, removing = new Set(ids);
      const targets = before.paths.filter((path) => removing.has(path.id));
      if (!targets.length) return false;
      const routinesNow = routineState(before).routines;
      const used = targets.find((target) => referencingRoutines(routinesNow, target.id).length);
      if (used) { alert('“' + used.name + '” is used by ' + referencingRoutines(routinesNow, used.id).map((candidate) => candidate.name).join(', ') + '. Change or remove those references before deleting the path.'); return false; }
      const pathLinks = (before.pathLinks || []).filter((link) => !removing.has(link.fromPathId) && !removing.has(link.toPathId));
      const paths = before.paths.filter((path) => !removing.has(path.id));
      if (!paths.length) paths.push({ ...blankPath('New path', before.robot), waypoints: [] });
      const entry = commitProjectChange(before, { ...before, paths, pathLinks: pathLinks.length === (before.pathLinks || []).length ? before.pathLinks : pathLinks });
      setActiveIdx((a) => {
        const kept = paths.findIndex((path) => path.id === before.paths[a]?.id);
        if (kept >= 0) return kept;
        const removedBefore = before.paths.slice(0, a).filter((path) => removing.has(path.id)).length;
        return Math.max(0, Math.min(a - removedBefore, paths.length - 1));
      });
      setSel({ kind: null, idx: -1 }); playbackStore.reset();
      if (targets.length === 1) announceDeletion(entry, 'Path deleted', 'Deleted path “' + targets[0].name + '”.');
      else announceDeletion(entry, targets.length + ' paths deleted', 'Deleted ' + targets.length + ' paths: ' + targets.map((target) => '“' + target.name + '”').join(', ') + '.');
      return true;
    };
    const delPath = (id) => delPaths([id]);
    const renamePath = (i, name) => { const clean = (name || '').trim(); if (!clean) return false; updatePathLibrary((pr) => { const paths = pr.paths.slice(); paths[i] = { ...paths[i], name: clean }; return { ...pr, paths }; }); return true; };
    const addPathFolder = () => {
      const folders = project.pathFolders || [], name = uniqueItemName(folders, 'New folder');
      const folder = { id: 'folder_' + (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36)), name };
      setProject((pr) => ({ ...pr, pathFolders: [...(pr.pathFolders || []), folder] }));
      return folder;
    };
    const renamePathFolder = (id, name) => {
      const clean = (name || '').trim(); if (!clean) return false;
      setProject((pr) => ({ ...pr, pathFolders: (pr.pathFolders || []).map((folder) => folder.id === id ? { ...folder, name: clean } : folder) })); return true;
    };
    const deletePathFolder = (id) => {
      if (!preflightDeletion()) return false;
      const deleted = deleteFolder(projectRef.current, id);
      if (!deleted) return false;
      const entry = recordUndo({ scope: PROJECT_SCOPE, touches: [], kind: 'folder', restore: deleted.change });
      projectRef.current = deleted.project; setProject(deleted.project);
      announceDeletion(entry, 'Folder deleted · Paths kept', 'Deleted folder “' + deleted.change.folder.name + '”. Its ' + deleted.change.memberIds.length + ' paths stay in the library.');
      return true;
    };
    // Moving paths or folders in the library is one project-wide Undo step; the open path stays open wherever it lands.
    const arrangeLibrary = (change) => {
      if (!preflightDeletion()) return false;
      const before = projectRef.current, next = change(before);
      if (next === before) return false;
      recordUndo({ scope: PROJECT_SCOPE, touches: [], kind: 'library', arrangement: captureArrangement(before, next) });
      projectRef.current = next; setProject(next);
      keepOpenPath(next);
      return true;
    };
    const arrangePaths = (ids, folderId, beforeId) => arrangeLibrary((current) => movePaths(current, ids, folderId, beforeId));
    const arrangeFolder = (id, beforeId) => arrangeLibrary((current) => moveFolder(current, id, beforeId));
    const setActive = (i) => { if (i === activeIdx && page === 'plan') return; setComparison(null); resetForPath(i); };
    const resetForRoutine = () => {
      setRoutineSel(null); routinePlaybackStore.reset(); setRoutineOutcomes({}); setRoutinePasses({});
    };
    const uniqueRoutineName = (base) => uniqueItemName(routines, base);
    const setActiveRoutine = (id) => {
      if (page !== 'auto') retireDeletion(true);
      if (id === routine.id && page === 'auto') return;
      commitFocusedDraft(); finishEdit(); playbackStore.reset();
      if (!routines.some((candidate) => candidate.id === id)) return;
      if (id !== routine.id) branchGeneration.current += 1;
      setProject((current) => withRoutineState(current, { ...routineState(current), activeRoutineId: id }));
      resetForRoutine(); setPage('auto');
    };
    const addRoutine = () => {
      if (page !== 'auto') retireDeletion(true);
      finishEdit(); playbackStore.reset();
      const created = blankRoutine(uniqueRoutineName('New routine'));
      commitRoutineState((state) => ({ routines: [...state.routines, created], activeRoutineId: created.id }));
      resetForRoutine(); setPage('auto'); return created;
    };
    const duplicateRoutine = (id) => {
      const source = routines.find((candidate) => candidate.id === id); if (!source) return null;
      const created = { ...clone(source), id: routineId(), name: uniqueRoutineName(source.name + ' copy') };
      commitRoutineState((state) => { const index = state.routines.findIndex((candidate) => candidate.id === id); const next = state.routines.slice(); next.splice(index + 1, 0, created); return { routines: next, activeRoutineId: created.id }; });
      resetForRoutine(); return created;
    };
    // Flip routine: a flipped copy of each path it follows and a new routine on them, as one project-wide Undo step.
    const [routineFlipId, setRoutineFlipId] = useState(null);
    useEffect(() => { setRoutineFlipId(null); }, [page, projectKey]);
    const applyRoutineFlip = ({ direction, name }) => {
      const before = projectRef.current, id = routineFlipId;
      if (projectTransitionRef.current || !before.routines.some((candidate) => candidate.id === id)) return 'The routine is no longer in the project.';
      if (uniqueItemName(before.routines, name) !== name) return 'A routine with that name already exists.';
      let next;
      try { next = flipRoutine(before, id, direction, name); }
      catch (error) { return error.message + ' Nothing was created.'; }
      finishEdit(); playbackStore.reset();
      commitProjectChange(before, next);
      keepOpenPath(next);
      branchGeneration.current += 1; resetForRoutine(); setRoutineFlipId(null);
      // The new routine's row takes focus from the dialog's opener once the dialog has closed.
      requestAnimationFrame(() => focusIfAvailable(document.querySelector('[data-library-item="' + next.activeRoutineId + '"]')));
    };
    const deleteRoutine = (id) => {
      if (!preflightDeletion()) return false;
      const live = routineState(projectRef.current), target = live.routines.find((candidate) => candidate.id === id);
      if (!target) return false;
      const entry = commitRoutineState((state) => { const index = state.routines.findIndex((candidate) => candidate.id === id); const next = state.routines.filter((candidate) => candidate.id !== id); if (!next.length) next.push(blankRoutine()); const activeRoutineId = state.activeRoutineId === id ? next[Math.min(index, next.length - 1)].id : state.activeRoutineId; return { routines: next, activeRoutineId }; });
      resetForRoutine();
      announceDeletion(entry, 'Routine deleted', 'Deleted routine “' + target.name + '”.');
      return true;
    };
    const renameRoutine = (id, name) => {
      const clean = (name || '').trim(); if (!clean) return false;
      // An unchanged name is not an edit; recording it would leave an empty Undo step.
      if (routineState(projectRef.current).routines.find((candidate) => candidate.id === id)?.name === clean) return true;
      commitRoutineState((state) => ({ ...state, routines: state.routines.map((candidate) => candidate.id === id ? { ...candidate, name: clean } : candidate) })); return true;
    };
    const agentCandidates = agentProposal && Array.isArray(agentProposal.candidates) ? agentProposal.candidates : [];
    const agentCandidate = agentCandidates.find((candidate) => candidate.id === agentCandidateId) || agentCandidates[0] || null;
    const agentPreviewRequest = useMemo(() => agentCandidate?.path ? { candidate: agentCandidate, robot, plannerId } : null, [agentCandidate, robot, plannerId]);
    useEffect(() => {
      if (agentProposal?.status === 'ready' && agentPreviewRequest) {
        agentPreviewer.request({ key: agentPreviewRequest, path: agentPreviewRequest.candidate.path, robot, plannerId, quality: 'final' });
      }
    }, [agentPreviewer, agentProposal, agentPreviewRequest, robot, plannerId]);
    const agentProposalPreview = agentProposalPreviewResult(agentPreview, agentCandidate, agentPreviewRequest, plannerId);
    const agentProposalCanApplyCandidate = canApplyAgentProposalCandidate(agentProposal, agentCandidate, agentProposalPreview);
    const rejectAgentProposal = useCallback(() => {
      if (!agentProposal) return;
      if (window.bordeauxAPI && window.bordeauxAPI.updateAgentProposalStatus) window.bordeauxAPI.updateAgentProposalStatus(agentProposal.id, 'rejected');
      const rejected = { ...agentProposal, status: 'rejected' };
      agentProposalRef.current = rejected;
      setAgentProposal(rejected);
    }, [agentProposal]);
    const applyAgentProposal = useCallback(() => {
      const proposalContext = agentProposalContext.current;
      const publishedContext = agentSync.published();
      const currentActivePathId = docRef.current && docRef.current.id;
      const contextMatches = agentProposalMatchesPublishedContext(agentProposal, agentSessionId, publishedContext, {
        project: projectRef.current,
        activePathId: currentActivePathId,
        editRevision: editStore.getRevision(),
        robotCatalogFingerprint: robotCatalogFingerprint.current,
        hasDraft: Boolean(editStore.getSnapshot()),
      });
      if (!agentProposal || agentProposal.status !== 'ready' || !contextMatches
        || !proposalContext || proposalContext.published !== publishedContext || proposalContext.id !== agentProposal.id
        || robotProjectState.operation || !agentProposalCanApplyCandidate
        || (agentProposal.blockingIssues && agentProposal.blockingIssues.length)) return;
      let nextIndex = activeIdx;
      let nextProject;
      if (agentProposal.operation === 'configureRobot') {
        if (!agentProposal.planning) return;
        nextProject = { ...project, robot: { ...project.robot, planning: clone(agentProposal.planning) } };
      } else if (!agentCandidate || agentCandidate.valid === false || !agentCandidate.path) return;
      else if (agentProposal.operation === 'replace') {
        nextIndex = project.paths.findIndex((path) => path.id === agentProposal.targetPathId);
        if (nextIndex < 0) return;
        const replacement = clone(agentCandidate.path); replacement.id = project.paths[nextIndex].id;
        const paths = project.paths.slice(), beforePath = paths[nextIndex]; paths[nextIndex] = replacement;
        nextProject = PathLinks.sync({ ...project, paths }, replacement.id, beforePath);
        // The preview shows this path only, so a part another path has on a linked waypoint can't move along unseen.
        const pulled = nextProject.paths.some((path, at) => at !== nextIndex && path.waypoints.some(({ place }, index) => place?.point !== project.paths[at].waypoints[index].place?.point));
        const refusal = PathLinks.partRefusal(project, replacement) ?? (pulled && { label: 'Couldn’t apply this proposal',
          detail: 'It moves a waypoint linked to a robot part in another path. Unlink that waypoint, or ask for a route that leaves it where it is.' });
        if (refusal) { setPartNotice({ ...refusal, refused: true }); return; }
      } else {
        nextIndex = project.paths.length;
        nextProject = { ...project, paths: [...project.paths, clone(agentCandidate.path)] };
      }
      commitProjectChange(project, nextProject);
      if (agentProposal.operation !== 'configureRobot') resetForPath(nextIndex);
      updateDirty(true);
      const appliedRevision = agentSync.revision() + 1;
      if (window.bordeauxAPI && window.bordeauxAPI.updateAgentProposalStatus) window.bordeauxAPI.updateAgentProposalStatus(agentProposal.id, 'applied', appliedRevision);
      const applied = { ...agentProposal, status: 'applied', appliedRevision };
      agentProposalRef.current = applied;
      setAgentProposal(applied);
    }, [agentProposal, agentCandidate, agentProposalCanApplyCandidate, project, activeIdx, agentSessionId, agentSync, editStore, robotProjectState.operation, updateDirty]);

    const routinePlans = useRoutinePlanning(page === 'auto', routine, project.paths, robot, project.field, plannerId);
    const lastRun = useRef({ steps: [], total: 0 });
    const run = useMemo(() => {
      if (page !== 'auto') return lastRun.current;
      const nextRun = AUTO.buildRun(routine, project.paths, robot, routineOutcomes, plannerId, robotProjectState.catalog, routinePlans, { repeatPasses: routinePasses });
      lastRun.current = nextRun;
      return nextRun;
    }, [page, routine, project.paths, robot, routineOutcomes, routinePasses, plannerId, robotProjectState.catalog, routinePlans]);
    // The same trace for a trial routine (the path library reads the pose where a chosen path would start).
    const traceRoutine = useCallback((trial) => AUTO.buildRun(trial, project.paths, robot, routineOutcomes, plannerId, robotProjectState.catalog, routinePlans, { repeatPasses: routinePasses }),
      [project.paths, robot, routineOutcomes, routinePasses, plannerId, robotProjectState.catalog, routinePlans]);
    // The path the routine path library is previewing on the field, with the pose it would start from.
    const [routinePathPreview, setRoutinePathPreview] = useState(null);
    // A changed trace (source, plans or local choices) stops playback so the robot never shows stale geometry.
    useEffect(() => { routinePlaybackStore.reset(); routinePlaybackStore.setTotal(run.total); }, [routinePlaybackStore, run]);
    // Choices belong to one routine in one project.
    useEffect(() => { setRoutineOutcomes({}); setRoutinePasses({}); }, [projectKey, routine.id]);
    const routineIssues = useMemo(() => (page === 'auto' ? [...AUTO.analyze(routine, project.paths, robotProjectState.catalog), ...routineCollisionIssues(routine, times)] : []),
      [page, routine, project.paths, robotProjectState.catalog, times]);
    useEffect(() => { if (page !== 'plan') playbackStore.pause(); if (page !== 'auto') routinePlaybackStore.pause(); }, [page, playbackStore, routinePlaybackStore]);

    const stepCount = (count, noun = 'step') => count + ' ' + noun + (count === 1 ? '' : 's');
    /** Footer copy for a replacing branch intent that removed steps: the event, then what it removed. Names stay in the detail. */
    const branchNotice = (intent, branch, outputs, commands, removed) => {
      const steps = stepCount(removed), branchSteps = stepCount(removed, 'branch step');
      const outputLabel = (name) => outputs.find((output) => output.name === name)?.label || name;
      if (intent.kind === 'command') {
        const next = commands.find((command) => command.id === intent.commandId);
        return ['Command changed · ' + steps, (next ? 'Changed command to “' + next.label + '”.' : 'Cleared the command.') + ' Removed ' + branchSteps + '.'];
      }
      if (intent.kind === 'removeRoute') {
        const index = branch.routes.findIndex((route) => route.id === intent.routeId);
        return ['Route removed · ' + steps, 'Removed route ' + (index + 1) + ' (' + AUTO.routeSummary(branch.routes[index]) + ') and ' + steps + '.'];
      }
      if (intent.kind === 'rebuild') return ['Routes rebuilt · ' + steps, 'Rebuilt routes for “' + outputLabel(branch.output) + '”. Removed ' + branchSteps + '.'];
      return intent.output
        ? ['Output changed · ' + steps, 'Branching on “' + outputLabel(intent.output) + '”. Removed ' + steps + ' from the previous routes.']
        : ['Branches removed · ' + steps, 'Removed the output branches and ' + steps + '.'];
    };
    /**
     * Command branch edits name stable IDs and merge into the live routine; no captured branch or route steps are written.
     * Every intent is fenced to the owner it rendered for. Replacing intents also preflight like deletion, once, and may
     * announce; field intents never flush, because a draft commit during that preflight arrives as one of them.
     * `keep` is a chooser's same-value choice: checked like any intent, it never preflights or records history.
     * Applied and unchanged results carry `current()`, true while the result still owns the routine, for deferred focus.
     */
    const branchIntent = (owner) => (nodeId, intent) => {
      const refused = { status: 'refused', removed: 0 };
      const live = () => { const state = routineState(projectRef.current); return state.routines.find((item) => item.id === state.activeRoutineId) || state.routines[0]; };
      const owns = () => {
        const after = live(), epoch = documentEpoch.current, generation = branchGeneration.current;
        return () => epoch === documentEpoch.current && generation === branchGeneration.current && live() === after
          && deletionContext.current.page === 'auto' && !projectTransitionRef.current;
      };
      const fenced = () => owner.epoch === documentEpoch.current && owner.generation === branchGeneration.current
        && owner.catalog === catalogRef.current && live().id === owner.routine.id;
      const replacing = ['command', 'output', 'rebuild', 'removeRoute'].includes(intent.kind);
      if (!fenced() || (replacing && (live() !== owner.routine || !preflightDeletion() || !fenced()))) return refused;
      const was = AUTO.locate(owner.routine, nodeId)?.node, at = AUTO.locate(live(), nodeId), node = at?.node;
      if (!was || !node || at.readOnly || node.type !== 'function' || node.cat !== 'command') return refused;
      // The control rendered for this command, output and value type; a later replacement is not its owner.
      const commandId = node.invocation?.commandId || '', branch = node.outputBranch, saved = was.outputBranch;
      if (commandId !== (was.invocation?.commandId || '') || branch?.output !== saved?.output
        || (branch?.schema !== saved?.schema && !robotValueSchemasEqual(branch?.schema, saved?.schema))) return refused;
      if (intent.kind === 'keep') return { status: 'unchanged', removed: 0, current: owns() };
      // A looping command, or one inside a group, never branches on its output.
      if (intent.kind === 'output' && intent.output && (node.invocation?.loop || at.groupIds?.length)) return refused;
      const commands = owner.catalog?.commands || [], outputs = AUTO.branchOutputs(commands.find((command) => command.id === commandId));
      let result, patch;
      if (intent.kind === 'command') {
        if (intent.commandId === commandId) return { status: 'unchanged', removed: 0, current: owns() };
        const next = intent.commandId ? commands.find((command) => command.id === intent.commandId) : null;
        if (intent.commandId && !next) return refused;
        // A command reporting the same output with the same value type keeps the branch, its routes and their steps.
        const carried = branch && AUTO.carryBranch(branch, AUTO.branchOutputs(next).find((output) => output.name === branch.output));
        result = { status: 'applied', removed: carried ? 0 : AUTO.routeSteps(branch?.routes || []) };
        const loop = next ? AUTO.carryLoop(node.invocation?.loop, next) : undefined;
        // Power estimates stay with the step; their settings no longer match, so they ask for review.
        const power = next && node.invocation?.power;
        // A name the team gave the step stays; a default title follows the new binding.
        patch = { title: AUTO.commandOwnName(node) || AUTO.commandDefaultTitle(next), invocation: next ? { commandId: next.id, arguments: commandArguments(next), ...(loop ? { loop } : {}), ...(power ? { power } : {}) } : null, outputBranch: carried ? clone(carried) : undefined,
          ...(node.driveUsage && { driveUsage: undefined }) };
      } else {
        result = AUTO.branchEdit(branch, outputs, intent);
        patch = { outputBranch: result.branch && clone(result.branch) };
      }
      if (result.status !== 'applied') return result.status === 'unchanged' ? { status: 'unchanged', removed: 0, current: owns() } : refused;
      if (replacing && intent.kind !== 'removeRoute') branchGeneration.current += 1;
      const entry = setRoutine((routine) => AUTO.update(routine, nodeId, patch));
      if (replacing && result.removed > 0) announceDeletion(entry, ...branchNotice(intent, branch, outputs, commands, result.removed));
      return { status: 'applied', removed: result.removed, current: owns() };
    };
    const acq = useMemo(() => ({
      outcomes: routineOutcomes,
      passes: routinePasses, fixedCounts: routine ? (fixedCounts.current[routine.id] ??= Object.create(null)) : {},
      // Generated-fallback descendants are read-only: no edit reaches them from any surface.
      set: (id, patch) => { if (!AUTO.locate(routine, id)?.readOnly) setRoutine((r) => AUTO.update(r, id, patch)); },
      branch: branchIntent({ routine, catalog: robotProjectState.catalog, epoch: deletionEpoch, generation: branchGeneration.current }),
      // Structural edits go through the model's checked operations; a rejected or no-op edit records no Undo entry.
      edit: (operation) => {
        const liveRoutine = () => { const live = routineState(projectRef.current); return live.routines.find((candidate) => candidate.id === live.activeRoutineId) || live.routines[0]; };
        // 1. A gesture computed from an older routine (Undo, source or routine change mid-gesture) must not roll back newer source.
        if (liveRoutine() !== routine) return { changed: false, routine, reason: 'The routine changed. Try again.' };
        // 2. A focused draft lands first, as its own Undo entry. An invalid draft keeps focus and blocks the gesture.
        if (!flushProjectDraft()) return { changed: false, routine, reason: 'Fix the highlighted value first.' };
        // 3. The typed operation is checked again against the live routine, which now includes the draft.
        const current = liveRoutine();
        const result = AUTO.editRoutine(current, operation);
        if (!result.changed) return result;
        setRoutine(() => result.routine);
        if (result.focusId) setRoutineSel(result.focusId);
        return result;
      },
      preflight: preflightDeletion,
      del: (id) => {
        const currentRoutine = () => { const state = routineState(projectRef.current); return state.routines.find((item) => item.id === state.activeRoutineId) || state.routines[0]; };
        if (currentRoutine() !== routine || !preflightDeletion()) return false;
        const current = currentRoutine();
        if (current.id !== routine.id) return false;
        const at = AUTO.locate(current, id);
        if (!at || at.readOnly) return false;
        const label = AUTO.nodeTitle(at.node, projectRef.current.paths, robotProjectState.catalog);
        const nested = AUTO.childLists(at.node).reduce((count, list) => count + AUTO.branchCount(list.nodes), 0);
        const next = at.siblings[at.index + 1] || at.siblings[at.index - 1], listKey = JSON.stringify(at.listRef);
        const entry = setRoutine((r) => AUTO.remove(r, id)); setRoutineSel(null);
        announceDeletion(entry, 'Step deleted' + (nested ? ' · ' + nested + ' nested steps' : ''), 'Deleted “' + label + '”' + (nested ? ' and ' + nested + ' nested steps' : '') + '.');
        const epoch = documentEpoch.current, after = currentRoutine(), focusOwner = document.activeElement;
        requestAnimationFrame(() => {
          if (epoch !== documentEpoch.current || deletionContext.current.page !== 'auto' || currentRoutine() !== after
            || (document.activeElement !== focusOwner && document.activeElement !== document.body)
            || projectTransitionRef.current || document.querySelector('dialog:modal,[aria-modal="true"]')) return;
          const step = [...document.querySelectorAll('.rt-step')].find((element) => element.dataset.id === next?.id);
          const add = [...document.querySelectorAll('.rt-panel .rt-addwrap')].find((element) => element.dataset.list === listKey)?.querySelector('.rt-add');
          (step?.querySelector('.rt-step-body') || add || document.querySelector('.rt-panel .rt-slot.first [tabindex="0"]'))?.focus();
        });
        return true;
      },
      select: (id) => {
        const selectedStep = document.querySelector('.rt-step.sel .rt-step-body');
        commitFocusedDraft(); setRoutineSel(id);
        if (id == null) requestAnimationFrame(() => { if (selectedStep?.isConnected) selectedStep.focus(); });
      },
      setOutcome: (id, br) => setRoutineOutcomes((o) => ({ ...o, [id]: br })),
      setPasses: (id, passes) => setRoutinePasses((current) => ({ ...current, [id]: passes })),
      openInEditor: (id) => {
        const idx = project.paths.findIndex((path) => path.id === id); if (idx < 0) return;
        setActive(idx); setPage('plan');
        if (times[id]?.collisions) requestProblem(id);
      },
      // A pose jump's fix: link the next path's start to the previous path's end, as Paths links points (its start
      // and any points already linked to it move there), named like a new shared point. One project Undo step.
      linkStart: (jump) => {
        const before = materializeProject();
        if (!AUTO.authoredPathJump(before.routines.find((item) => item.id === before.activeRoutineId), jump)) return 'unchanged';
        const from = before.paths.find((path) => path.id === jump.fromPathId);
        if (!from?.waypoints.length || from.id === jump.toPathId || !before.paths.find((path) => path.id === jump.toPathId)?.waypoints.length) return 'unchanged';
        return commitProjectChange(before, linkWaypoint(before, jump.toPathId, 0, from.id, from.waypoints.length - 1), PROJECT_SCOPE) ? 'applied' : 'unchanged';
      },
    }), [routineOutcomes, routinePasses, routine, project.paths, robotProjectState.catalog, preflightDeletion, deletionEpoch, branchGeneration.current]);
    const selectRoutineStep = useCallback((id) => { commitFocusedDraft(); setRoutineSel(id); }, []);
    const autoFieldActions = useMemo(() => ({ selectNode: (id) => { commitFocusedDraft(); setRoutineSel((s) => s === id ? null : id); }, deleteNode: acq.del, select: () => selectRoutineStep(null) }), [selectRoutineStep, acq]);

    const onFit = useCallback(() => setView(FIT), []);
    const zoomBy = useCallback((factor) => setView((v) => {
      const cx = v.x + v.w / 2, cy = v.y + v.h / 2;
      const nw = Math.max(IMG_W * 0.12, Math.min(IMG_W * 1.6, v.w * factor));
      const nh = v.h * nw / v.w;
      return { x: cx - nw / 2, y: cy - nh / 2, w: nw, h: nh };
    }), []);
    const zoomPct = Math.round(FIT.w / view.w * 100);
    const compareTrajectory = (mode) => {
      if (mode === 'normal' && !normalReady) return;
      playbackStore.reset();
      setComparison({ documentKey: projectKey, id: doc.id, key: planningKey, mode });
    };
    // The Heading tab is about tags, so the path wears the Tags seen colors while it is open. Leaving it puts back
    // the color that was showing, unless another one was picked in the meantime.
    const colorBeforeHeading = useRef(null);
    useEffect(() => {
      if (headingOpen) {
        setMetric((current) => { if (current !== 'tags') colorBeforeHeading.current = current; return 'tags'; });
      } else if (colorBeforeHeading.current) {
        const earlier = colorBeforeHeading.current;
        colorBeforeHeading.current = null;
        setMetric((current) => current === 'tags' ? earlier : current);
      }
    }, [headingOpen]);
    const chooseOptimizationTab = (tab) => {
      if (tab === optimizationTab) return;
      setOptimizationTab(tab);
      compareTrajectory(tab === 'heading' && headingResult ? 'heading' : 'selected');
    };
    const activeHeadingKey = useRef(null);
    activeHeadingKey.current = headingOpen ? headingKey : null;
    const headingJob = useRef(null);
    const cancelHeading = () => {
      const active = headingJob.current;
      if (!active) return;
      headingJob.current = null;
      active.job.cancel();
      setHeadingSearch((search) => search?.pending && search.key === active.key ? null : search);
    };
    useEffect(() => () => headingJob.current?.job.cancel(), []);
    useEffect(() => {
      if (headingJob.current && headingJob.current.key !== activeHeadingKey.current) cancelHeading();
    }, [headingOpen, headingKey]);
    /** Runs a search in the worker; only the matching Heading view may use its reply. */
    const findHeadings = () => {
      if (!headingOpen || headingBlocker || editStore.getSnapshot()) return;
      cancelHeading();
      setHeadingSearch({ key: headingKey, pending: true });
      setHeadingApplied(null);
      setComparison(null);
      const job = findHeadingsForTags({ path: doc, robot, field: project.field });
      const request = { key: headingKey, job };
      headingJob.current = request;
      const finish = (result, error = '') => {
        if (headingJob.current !== request || activeHeadingKey.current !== request.key) return;
        headingJob.current = null;
        setHeadingSearch({ key: request.key, result, error });
        if (result) compareTrajectory('heading');
      };
      job.then((result) => finish(result), (error) => finish(null, error.message || String(error)));
    };
    /** Adds the search's rotation targets to the path as one undoable edit. Nothing else on the path changes. */
    const applyHeadings = () => {
      if (!headingOpen || headingBlocker || !headingResult || editStore.getSnapshot()) return;
      const current = projectRef.current;
      const currentPath = current.paths.find((path) => path.id === doc.id);
      if (!currentPath || headingSearchKey(projectKey, doc.id, pathPlanningKey(currentPath, current.robot, current.field), current.robot.cameras) !== headingKey) return;
      const nextPath = { ...currentPath, targets: [...currentPath.targets, ...headingResult.addedTargets.map((target) => ({ ...target }))] };
      beginHistory();
      playbackStore.reset();
      setComparison(null);
      writeDoc(nextPath);
      setHeadingApplied({ documentKey: projectKey, path: nextPath });
    };
    const closeOptimization = () => {
      compareTrajectory('selected');
      setOptimizationOpen(false);
      setInspectorOpen(false);
      document.querySelector('.optimizer-toggle')?.focus();
    };
    const toggleOptimization = () => {
      if (optimizationOpen) {
        closeOptimization();
        return;
      }
      setInspectorOpen(false);
      setOptimizationOpen(true);
      optimizer.warm(doc.id);
    };
    const startOptimization = (deadline) => {
      setComparison(null);
      void optimizer.start(doc.id, deadline);
    };
    /** "Find a way around" on a field collision: the ordinary search, in the panel that shows its progress and result. */
    const findWayAround = () => {
      if (!flushProjectDraft()) return;
      chooseOptimizationTab('path');
      setInspectorOpen(false);
      setOptimizationOpen(true);
      // A finished search of this same path is offered again rather than repeated.
      if (!currentSearch?.value?.finalTrajectory) startOptimization('common');
    };
    /**
     * Applies one result of the last search, 'shape' or 'candidate', by writing its curve into the path as one
     * undoable edit. Waypoints the route adds are flagged so a later Optimize may move or remove them.
     */
    const applyOptimization = (kind) => {
      const chosen = kind === 'shape' ? candidate?.shape : candidate;
      const geometry = chosen?.finalTrajectory?.routeGeometry;
      if (!geometry || editStore.getSnapshot()) return;
      const current = projectRef.current;
      const currentPath = current.paths.find((path) => path.id === doc.id);
      if (!currentPath || pathPlanningKey(currentPath, current.robot, current.field) !== planningKey) return;
      try {
        const nextPath = applyRoute(currentPath, geometry);
        delete nextPath.optimizationNeedsReview;
        cancelHeading();
        setHeadingSearch(null);
        beginHistory();
        playbackStore.reset();
        setComparison(null);
        writeDoc(nextPath);
        setApplied({ documentKey: projectKey, path: nextPath });
        setApplyError('');
      } catch (error) { setApplyError(error.message || 'The candidate could not be applied.'); }
    };

    // ---- desktop project workflow ----
    // A restored recovery loads detached: no target, dirty, with its origin kept only as display metadata.
    const loadProject = useCallback((incoming, location, { recoveredFrom: origin = null, session } = {}) => {
      bdxSaveFailure.current = null;
      fixedCounts.current = Object.create(null);
      retireDeletion(true);
      documentEpoch.current += 1;
      exportJobs.current.clear(); exportShown.current = 0;
      sessionContext.current = session?.context || null;
      setSessionRecordId(session?.recoveryRecordId || null);
      refreshSessionRecord();
      setBdxPending(false);
      setRecoveryState(null);
      setRecoveredFrom(origin);
      setReloadKept(null); setShowFailure(null); setActionNotice(null);
      invalidateScheduledAutosave();
      cancelEdit();
      optimizer.reset();
      setComparison(null);
      const name = projectFolderName(location);
      const { project: next, separated } = openProject(name ? { ...incoming, name } : incoming);
      setPartNotice(separated.length ? { label: 'Unlinked ' + separated.join(', '),
        detail: 'This project had several robot parts on one linked spot, which now holds one. Nothing moved, and every part is still on its point.' } : null);
      setProjectKey((key) => key + 1);
      setLibraryPreferenceKey(next.name + ':' + next.paths[0].id);
      const robotGeneration = ++robotRestoreGeneration.current;
      const requestedPathId = next.editor && next.editor.activePathId;
      const requestedPathIndex = requestedPathId ? next.paths.findIndex((path) => path.id === requestedPathId) : -1;
      skipDirty.current = true;
      projectRef.current = next;
      setProject(next);
      setActiveIdx(requestedPathIndex >= 0 ? requestedPathIndex : 0); setSel({ kind: null, idx: -1 }); setRoutineSel(null);
      playbackStore.reset();
      routinePlaybackStore.reset();
      setExportError('');
      setBdxNotice(''); setSaveReport(null); setProblemRequest(null);
      setApplyError('');
      history.clear();
      updateDirty(Boolean(origin));
      setRobotProjectState((current) => ({ ...current, status: 'unlinked', operation: null, catalog: null, integration: null, bookmarkId: null, suggestion: null, error: '', notice: '', linkError: '' }));
      // The desktop restores robot code per project session; a host without sessions (the SystemCore) has one command list.
      if (window.bordeauxAPI?.restoreProjectRobotCode && (session?.context || !lifecycle)) void restoreRobotCode(session?.context ?? null, robotGeneration);
      else if (next.editor && next.editor.robotProjectBookmarkId) void openRecentRobotProject(next.editor.robotProjectBookmarkId, robotGeneration);
    }, [cancelEdit, history, invalidateScheduledAutosave, lifecycle, openRecentRobotProject, restoreRobotCode, playbackStore, refreshSessionRecord, routinePlaybackStore, updateDirty]);
    // Older desktop builds and browser fixtures without the startup API keep the previous restore race handling.
    useEffect(() => {
      let active = true;
      if (!window.bordeauxAPI || typeof window.bordeauxAPI.getProjectStartup === 'function' || typeof window.bordeauxAPI.restoreLastProject !== 'function') return undefined;
      const sourceProject = projectRef.current;
      const editRevision = editStore.getRevision();
      void enqueuePersistence(() => window.bordeauxAPI.restoreLastProject()).then(async (result) => {
        if (!active) return;
        // No last project: the blank document never goes through loadProject, so restore the host's command list here.
        if (!result) {
          if (window.bordeauxAPI.restoreProjectRobotCode) void restoreRobotCode(null, ++robotRestoreGeneration.current);
          return;
        }
        if (sourceProject !== projectRef.current || editRevision !== editStore.getRevision() || dirtyRef.current) {
          invalidateScheduledAutosave();
          await window.bordeauxAPI.newProject();
          updateDirty(true);
          return;
        }
        if (result.location) setProjectLocation(result.location);
        loadProject(result.project, result.location, { session: result.session });
      }).catch((error) => console.warn('Could not restore the last project:', error));
      return () => { active = false; };
    }, [editStore, enqueuePersistence, invalidateScheduledAutosave, loadProject, restoreRobotCode, updateDirty]);
    const prepareProjectReplacement = useCallback(() => {
      invalidateScheduledAutosave();
      cancelEdit();
    }, [cancelEdit, invalidateScheduledAutosave]);
    const projectLocationRef = useRef(projectLocation); projectLocationRef.current = projectLocation;
    // Every open, create and switch runs here, one at a time. The focused draft commits and a live gesture finishes
    // first; from then until the target is loaded or the attempt ends, the transition owns the window: the Projects
    // sheet (or the pending sheet for native-menu switches) stays modal and cannot be dismissed, because the backend
    // activation cannot be cancelled. A second request is refused, not queued. In one persistence-queue step, pending
    // work is saved (again, if anything changed while saving) before the target opens, so nothing can land between
    // them. A failed save blocks the switch and keeps editing; an unsaved Untitled project needs Save or an explicit
    // "Don't save". `before` runs such a fix inside the same ownership. The old project stays if opening fails.
    const projectTransitionRef = useRef(null);
    const [projectTransition, setProjectTransition] = useState(null);
    const departureRef = useRef(null);
    // The one owner of the window for a switch, restore, create or departure. Main issues the transition id (when it
    // supports it), so a departure that arrives meanwhile can name it and resume once main has been told it ended.
    const takeTransition = useCallback((owner, { label = '' } = {}) => {
      const api = window.bordeauxAPI;
      const transition = { owner, label, phase: owner === 'departure' ? 'saving' : 'opening', localId: 'transition-' + Math.random().toString(36).slice(2) };
      transition.token = null;
      transition.ready = typeof api?.beginProjectTransition === 'function'
        ? Promise.resolve(api.getProjectSession()).then((session) => api.beginProjectTransition(session.context))
          .then((token) => { transition.token = token || null; return token?.id || null; }, () => null)
        : Promise.resolve(null);
      projectTransitionRef.current = transition;
      flushSync(() => setProjectTransition(transition));
      return transition;
    }, []);
    const releaseTransition = useCallback((transition) => {
      if (projectTransitionRef.current !== transition) return;
      projectTransitionRef.current = null;
      setProjectTransition(null);
      void transition.ready.then(async (id) => {
        if (transition.token) await Promise.resolve(window.bordeauxAPI?.endProjectTransition?.(transition.token)).catch(() => undefined);
        departureRef.current?.transitionEnded(transition, id);
      });
    }, []);
    const switchProject = useCallback((open, { discard = false, owner = 'menu', before } = {}) => {
      if (!window.bordeauxAPI) return Promise.resolve({ canceled: true });
      if (projectTransitionRef.current) return Promise.resolve({ busy: true });
      if (!flushProjectDraft()) return Promise.resolve({ blocked: 'invalid' });
      const hadGesture = Boolean(editStore.getSnapshot());
      flushSync(() => finishEdit());
      const transition = takeTransition(owner);
      const phase = (next) => { if (projectTransitionRef.current === transition) setProjectTransition({ ...transition, phase: next }); };
      const run = async () => {
        // A fix inside this switch (Save copy) saves first, and may stop it: nothing opens after a stop result.
        if (before) phase('saving');
        await transition.ready;
        const stop = before && await before(transition);
        if (stop) return stop;
        return enqueuePersistence(async () => {
          const folder = projectLocationRef.current?.folderPath;
          for (let round = 0, changed = hadGesture; ; round += 1) {
            if (!changed && !dirtyRef.current && !hasProjectInputDraft() && !editStore.getSnapshot()) break;
            // Don't save opens without saving; these edits stay unsaved in the project left behind.
            if (discard) break;
            if (!folder) return { blocked: 'untitled', subject: projectRef.current.name };
            if (round === 3) {
              setSaveState({ status: 'error', error: 'The project kept changing while saving.' });
              return { blocked: 'failed', subject: projectFolderName(projectLocationRef.current) || projectRef.current.name, message: 'The project kept changing while saving' };
            }
            phase('saving');
            invalidateScheduledAutosave();
            const source = { project: projectRef.current, editRevision: editStore.getRevision(), draftGeneration: draftInputGeneration.current };
            setSaveState({ status: 'saving', error: '' });
            let saved;
            try { saved = await persistSource(materializeProject()); }
            catch (error) { saved = { error: operationErrorMessage(error) }; }
            if (!saved?.saved) {
              const error = saved?.error || 'The project folder is unavailable.';
              setSaveState({ status: 'error', error, sourceChange: saved?.sourceChange }, { user: true });
              return { blocked: 'failed', subject: projectFolderName(projectLocationRef.current) || projectRef.current.name, message: firstFact(error), detail: error,
                sourceChange: saved?.sourceChange };
            }
            setSaveState(savedState());
            changed = !projectPersistenceStayedCurrent(source, { project: projectRef.current, editRevision: editStore.getRevision(), draftGeneration: draftInputGeneration.current });
            if (!changed) { updateDirty(false); break; }
          }
          phase('opening');
          const result = await open();
          if (!result) return { canceled: true };
          prepareProjectReplacement();
          projectLocationRef.current = result.location || null;
          setProjectLocation(result.location || null);
          setSaveState({ status: result.location?.projectPath ? 'saved' : 'draft', error: '' });
          loadProject(result.project, result.location, { recoveredFrom: result.recoveredFrom || null, session: result.session });
          // An opened document is main's target, so checkpoints may run (also after a failed startup detach).
          startupSettled.current = true; startupDetachFailed.current = false;
          return { opened: true };
        });
      };
      return run().finally(() => releaseTransition(transition));
    }, [editStore, enqueuePersistence, finishEdit, flushProjectDraft, invalidateScheduledAutosave, loadProject, materializeProject, persistSource, prepareProjectReplacement, releaseTransition, setSaveState, takeTransition, updateDirty]);
    // Reload from disk, a changed workspace's fix: main keeps these exact edits as a recovery copy, then opens the project
    // as it is on disk. Nothing is written to the source. It uses the switch's owner (transition, queue, load reset), but
    // it never saves first. Unless main reloaded, this document stays, still unsaved, with its fixes.
    const reloadSource = useCallback(() => {
      const api = window.bordeauxAPI;
      if (!lifecycle || typeof api?.reloadProjectSource !== 'function') return Promise.resolve({ canceled: true });
      return reloadFromDisk({
        busy: () => Boolean(projectTransitionRef.current),
        prepare: () => { if (!flushProjectDraft()) return false; flushSync(() => finishEdit()); return true; },
        queue: persistenceQueue, invalidateAutosave: invalidateScheduledAutosave, epoch: () => documentEpoch.current, context: () => sessionContext.current,
        begin: () => takeTransition('menu', { label: 'Reloading…' }), end: releaseTransition,
        api, materialize: materializeProject, nextRevision: nextSnapshotRevision,
        apply: (result, epoch0) => {
          if (epoch0 !== documentEpoch.current) return { reloadFailed: 'stale' };
          if (result?.status === 'reloaded' && result.opened?.project) {
            const { opened, session, kept } = result;
            prepareProjectReplacement();
            projectLocationRef.current = opened.location || null;
            setProjectLocation(opened.location || null);
            setSaveState({ status: 'saved', error: '' });
            loadProject(opened.project, opened.location, { session });
            if (kept?.capturedAt) setReloadKept({ at: kept.capturedAt, recordId: kept.storedSnapshot?.recordId || null });
            announceAction((projectFolderName(opened.location) || opened.project.name) + ' reloaded · earlier edits are in Recovered edits');
            startupSettled.current = true; startupDetachFailed.current = false;
            return { opened: true, kept };
          }
          // Main committed, then another project won: nothing loads, the old editor isn't told it was kept, and main's
          // newer session (its record) is never ascribed to it.
          if (result?.status === 'superseded' || result?.status === 'reloaded') {
            setSaveState({ status: 'error', error: result.fact || 'Couldn’t reload the project' });
            return { reloadFailed: 'superseded' };
          }
          const fact = result?.fact || 'Couldn’t reload the project', recovery = reloadRecovery(result);
          if (recovery) setRecoveryState(recovery);
          // A kept copy can move this session to a reused record; adopt it only for that same context.
          if (result?.kept) adoptSessionRecord(result.session, epoch0);
          const current = saveStateRef.current;
          if (current.status === 'error' && !current.retryExport) setSaveState({ ...current, writing: false, reloadError: fact });
          announceAction('Couldn’t reload · ' + fact);
          return { reloadFailed: result?.code || 'rejected' };
        },
      });
    }, [adoptSessionRecord, announceAction, finishEdit, flushProjectDraft, invalidateScheduledAutosave, lifecycle, loadProject, materializeProject, nextSnapshotRevision, persistenceQueue,
      prepareProjectReplacement, releaseTransition, setSaveState, takeTransition]);
    // Show file for a changed document: the menu has closed, so a failure is announced and kept for the next menu.
    // A late answer for a replaced document, another file or an older press shows nothing.
    const showSequence = useRef(0);
    const showSourceFile = useCallback(async () => {
      const api = window.bordeauxAPI, file = saveStateRef.current.sourceChange?.file;
      if (!lifecycle || typeof api?.revealProjectSource !== 'function' || !file) return;
      const epoch = documentEpoch.current, sequence = ++showSequence.current, generation = saveStateEpoch.current;
      const current = () => sequence === showSequence.current && epoch === documentEpoch.current && generation === saveStateEpoch.current;
      setShowFailure(null);
      let result;
      try { result = await showProjectSource(api, file, sessionContext.current, current); }
      catch (error) { result = { revealed: false, fact: firstFact(error) }; }
      if (result?.revealed || !current()) return;
      const fact = result?.fact || 'Couldn’t show file';
      setShowFailure({ epoch, generation, fact });
      announceAction('Couldn’t show ' + file + ' · ' + fact);
    }, [announceAction, lifecycle]);
    const presentProjects = useCallback((mode, notice, focusRecordId) => {
      if (projectTransitionRef.current) return;
      if (!notice && !flushProjectDraft()) return;
      flushSync(() => finishEdit());
      setProjectsDialog((current) => ({ mode, notice, ...(focusRecordId ? { focusRecordId } : {}), returnFocus: current?.returnFocus || document.activeElement }));
    }, [finishEdit, flushProjectDraft]);
    // One sheet at a time, in this direction too: a Projects or New request (native menu, a blocked switch's notice) that
    // arrives while another sheet is presented (the update panel) waits for it, then presents through the usual checks.
    // The latest request wins, a notice is kept, and a request from a replaced document is dropped. An open Projects sheet
    // still switches between Projects and New in place.
    // Another sheet is presented (or the update panel is due): the one-sheet rule's single test.
    const otherSheetUp = () => appUpdateStateRef.current?.visible && appUpdateStateRef.current.phase === 'installing' || document.querySelector('dialog:modal, [role="dialog"][aria-modal="true"]');
    const showProjects = useCallback((mode, notice, focusRecordId) => {
      if (projectTransitionRef.current) return;
      // Every new request consumes the one held before it, whether it waits or presents now, so an older held request can
      // never replace it later. A held notice from this document travels with the newest request; an older document's never.
      const epoch = documentEpoch.current, held = menuSheet.current;
      menuSheet.current = null;
      notice = notice || (held?.epoch === epoch ? held.notice : undefined);
      if (!projectsDialogRef.current && otherSheetUp()) {
        menuSheet.current = { mode, notice, focusRecordId, epoch };
        setStartupSheetQueued((count) => count + 1);
        return;
      }
      presentProjects(mode, notice, focusRecordId);
    }, [presentProjects]);
    // Manage… from the chip or a departure: the copies on their own, and Back returns to what opened them. Never over
    // another sheet or dialog (a departure that began meanwhile keeps the window).
    const manageRecoveries = useCallback(() => {
      if (projectTransitionRef.current || document.querySelector('dialog:modal') || !flushProjectDraft()) return;
      flushSync(() => finishEdit());
      setProjectsDialog((current) => current || { mode: 'recoveries', returnFocus: document.activeElement });
    }, [finishEdit, flushProjectDraft]);
    // A listing with room again retires a full-storage fact; the copy that failed is still reported as missing.
    const noteRecoveryCapacity = useCallback((capacity) => setRecoveryState((recovery) => recoveryAfterListing(recovery, capacity)), []);
    // Native menu opens report a blocked switch or failure in the Projects sheet, where its fix lives.
    const switchFromMenu = useCallback((open) => {
      const run = (options) => switchProject(open, options);
      return run().then((result) => { if (result?.blocked) showProjects('list', { ...result, run }); },
        (error) => showProjects('list', { blocked: 'error', message: firstFact(error), run }));
    }, [showProjects, switchProject]);
    // `skip` (first-use) leaves the blank Untitled ready to draw; `restored` announces the new state from the chip.
    const closeProjects = useCallback((reason) => {
      if (projectTransitionRef.current) return;
      const target = reason === 'restored' ? null : projectsDialog?.returnFocus;
      const epoch = documentEpoch.current;
      // Remove the modal before restoring focus: a RAF can run before an async React update commits.
      flushSync(() => setProjectsDialog(null));
      const afterClose = document.activeElement;
      if (reason === 'skip') setTool('waypoint');
      requestAnimationFrame(() => {
        if (epoch !== documentEpoch.current || projectTransitionRef.current || document.querySelector('dialog:modal, [role="dialog"][aria-modal="true"]')) return;
        if (document.activeElement !== afterClose && document.activeElement && document.activeElement !== document.body) return;
        if (reason === 'skip' && focusIfAvailable(document.querySelector('.fieldsvg'))) return;
        if (target !== document.body && !target?.closest('dialog') && focusIfAvailable(target)) return;
        focusIfAvailable(document.querySelector('.project-chip'));
      });
    }, [projectsDialog]);
    // Applies a source save's canonical location and folder name; dirty clears only for the exact saved model.
    const applySavedSource = useCallback((location, source, canonical) => {
      sourceSaves.current += 1;
      const stayedCurrent = projectPersistenceStayedCurrent(source, { project: projectRef.current, editRevision: editStore.getRevision(), draftGeneration: draftInputGeneration.current });
      const reconciled = reconcileSavedRobotLink(projectRef.current, source.project, canonical);
      if (reconciled !== projectRef.current) {
        if (stayedCurrent) skipDirty.current = true;
        projectRef.current = reconciled; setProject(reconciled);
        if (stayedCurrent) source.project = reconciled;
        if (reconciled.editor?.labviewProjectPath === null) setRobotProjectState((current) => ({ ...current, status: 'missing', catalog: null, integration: null, bookmarkId: null }));
      }
      if (location) {
        projectLocationRef.current = location;
        setProjectLocation(location);
        if (location.folderPath) setRecoveredFrom(null);
        const name = projectFolderName(location);
        if (name && projectRef.current.name !== name) {
          if (stayedCurrent) skipDirty.current = true;
          const renamed = { ...projectRef.current, name };
          projectRef.current = renamed;
          setProject(renamed);
          // Reopening derives the same key, so choices made after a copy belong to the copy.
          const key = name + ':' + renamed.paths[0].id;
          rememberPushSelection.current(key);
          setLibraryPreferenceKey(key);
          // The renamed model is the saved one; later comparisons use it.
          if (stayedCurrent) source.project = renamed;
        }
      }
      if (stayedCurrent) updateDirty(false);
      return stayedCurrent;
    }, [editStore, updateDirty]);
    // Explicit Save regenerates Paths/*.bdx after its source phase. Each Save whose source committed becomes an export
    // candidate; "Updating BDX" stays while any candidate is unresolved. A source receipt is not proof that a newer
    // export ran: a candidate refused after its source saved (e.g. an earlier export still holds the folder) reports
    // BDX not updated. An outcome is shown unless a newer candidate's outcome is already shown, and only for the same
    // document; a cancelled picker or a failure before source never becomes a candidate.
    const attachExport = useCallback((saving) => {
      const sequence = ++exportSequence.current, epoch = documentEpoch.current;
      exportJobs.current.add(sequence);
      setBdxPending(true);
      const decide = (failure, report = null) => {
        exportJobs.current.delete(sequence);
        if (epoch !== documentEpoch.current) return;
        setBdxPending(exportJobs.current.size > 0);
        if (sequence < exportShown.current) return;
        exportShown.current = sequence;
        bdxSaveFailure.current = failure;
        setSaveReport(report);
        const current = saveStateRef.current;
        if (current.status === 'saved' || current.status === 'draft' || (current.status === 'error' && current.retryExport)) {
          setSaveState(failure ? { status: 'error', ...failure, retryExport: true } : { status: 'saved', error: '' });
        }
      };
      void Promise.resolve(saving).then((result) => decide(result?.exportError ? { error: result.exportError, exportDetails: result.exportDetails || null } : null, result?.exportReport),
        (error) => { const cause = operationErrorMessage(error); decide({ error: 'Project saved; BDX files were not updated. ' + cause, exportDetails: { cause, partial: false } }); });
    }, [setSaveState]);
    // Every explicit save (⌘S, native menu, chip, Retry, the Save copy picker fallback) stops here until startup has settled
    // with this window's own target; after a failed detach main may still hold the previous project's folder.
    const saveProject = useCallback((saveAs) => {
      if (!window.bordeauxAPI) return;
      if (!startupSettled.current) { showNoSaveTarget(); return; }
      return enqueuePersistenceAfterPreflight(enqueuePersistence, flushProjectDraft, async () => {
        if (!startupSettled.current) { showNoSaveTarget(); return; }
        const api = window.bordeauxAPI;
        const source = { project: projectRef.current, editRevision: editStore.getRevision(), draftGeneration: draftInputGeneration.current };
        // A cancelled picker puts back exactly what this Save replaced, including a failure, its fixes and its try.
        const prior = saveStateRef.current, priorAttempts = failedSaves.current;
        setSaveState({ status: 'saving', error: '' });
        const savingEpoch = saveStateEpoch.current;
        const cancelled = () => { if (saveStateEpoch.current === savingEpoch) restoreSaveState(prior, priorAttempts); };
        const failed = (error, sourceChange) => {
          // A queued autosave must not hide the explicit save failure or its retry action.
          invalidateScheduledAutosave();
          setSaveState({ status: 'error', error, sourceChange, retrySave: true, retrySaveAs: saveAs === true }, { user: true });
        };
        const savedSource = (location, canonical) => {
          applySavedSource(location, source, canonical);
          setSaveState(savedState(), { user: true });
        };
        try {
          if (lifecycle && typeof api.saveProjectWithCheckpoint === 'function') {
            // The queue slot is released on this Save's exact source-phase update; BDX then finishes on its own.
            const session = await readBoundSession(), revision = nextSnapshotRevision();
            let saving;
            const outcome = await new Promise((resolve) => {
              const stop = checkpointChannel.watch(checkpointMatch({ mode: 'background', snapshotRevision: revision, context: session.context }), (update) => {
                const recovery = recoveryOutcome(update); if (recovery) setRecoveryState(recovery);
                if (update.source !== 'pending') { stop(); resolve({ update }); }
              });
              saving = api.saveProjectWithCheckpoint({ context: session.context, snapshotRevision: revision, project: materializeProject(), saveAs: saveAs === true });
              saving.then((result) => { stop(); resolve({ result }); }, (error) => { stop(); resolve({ error }); });
            });
            await readBoundSession().catch(() => undefined);
            if (outcome.update?.source === 'saved' || outcome.result?.saved) { savedSource((outcome.update || outcome.result).location, (outcome.update || outcome.result).canonicalProject); attachExport(saving); }
            else if (outcome.update) failed(outcome.update.sourceFact || 'Couldn’t write the project', sourceChangeOf(outcome.update));
            else if (outcome.result?.canceled) cancelled();
            else failed(operationErrorMessage(outcome.error || 'Couldn’t write the project'));
            return;
          }
          const result = await api.saveProject(materializeProject(), saveAs === true);
          if (result && result.canceled) { cancelled(); return; }
          if (result?.saved) {
            bdxSaveFailure.current = result.exportError ? { error: result.exportError, exportDetails: result.exportDetails || null } : null;
            setSaveReport(result.exportReport || null);
            savedSource(result.location, result.canonicalProject);
          }
        } catch (error) {
          failed(operationErrorMessage(error));
        }
      });
    }, [readBoundSession, applySavedSource, attachExport, checkpointChannel, editStore, enqueuePersistence, flushProjectDraft, invalidateScheduledAutosave, lifecycle, materializeProject, nextSnapshotRevision, restoreSaveState, setSaveState, showNoSaveTarget]);
    // Save copy… opens New's form for a copy; ⌘S does too when there is no folder to save into. The native picker stays
    // only for a bridge without the form's defaults (older fixtures, the browser).
    const requestSaveCopy = useCallback((saveAs = true) => {
      if (typeof lifecycle?.getProjectCopyDefaults !== 'function' || (!saveAs && projectLocationRef.current?.folderPath)) return saveProject(saveAs);
      if (!startupSettled.current) return showNoSaveTarget();
      showProjects('copy');
    }, [lifecycle, saveProject, showNoSaveTarget, showProjects]);
    // A copy is submitted only for this exact document, epoch and generation. Each of its effects then also needs its own
    // form submission (`current`), transition and epoch, at the entry generation or the one its own commit acknowledged
    // (exactly entry + 1). Whatever fails either check leaves App unchanged.
    const ownsCopy = useCallback((owner) => Boolean(owner) && owner.epoch === documentEpoch.current && sameContext(owner.context, sessionContext.current), []);
    const copyLive = useCallback((a) => a.current() && projectTransitionRef.current === a.transition && a.owner.epoch === documentEpoch.current
      && sameDocument(a.owner.context, sessionContext.current) && [a.owner.context.targetGeneration, a.accepted].includes(sessionContext.current.targetGeneration), []);
    // One copy inside a transition (its own, or a blocked switch's before it opens): the exact current model goes into a
    // new folder through the explicit Save pipeline, and this document's target becomes the copy. Nothing is loaded.
    const copyBody = useCallback(async (copyTo, owner, transition, current, direct) => {
      const a = { owner, transition, current }, ack = { ...owner.context, targetGeneration: owner.context.targetGeneration + 1 }, changed = { copyFailed: 'The project changed' };
      const note = (update) => { const recovery = recoveryOutcome(update); if (recovery) setRecoveryState(recovery); };
      await transition.ready;
      if (!transition.token) return { copyFailed: 'The project is busy · Try again' };
      return !copyLive(a) ? changed : enqueuePersistence(async () => {
        if (!copyLive(a)) return changed;
        const source = { project: projectRef.current, editRevision: editStore.getRevision(), draftGeneration: draftInputGeneration.current }, revision = nextSnapshotRevision();
        let saving;
        const outcome = await new Promise((resolve) => {
          const stop = checkpointChannel.watch(checkpointMatch({ mode: 'background', snapshotRevision: revision, context: owner.context }), (update) => {
            // A receipt before the commit counts only at the entry generation; the terminal's is taken below.
            if (update.source !== 'pending') { stop(); resolve({ update }); } else if (sameContext(update.context, owner.context) && copyLive(a)) note(update);
          });
          saving = lifecycle.saveProjectWithCheckpoint({ context: owner.context, snapshotRevision: revision, project: materializeProject(), copyTo, transition: transition.token });
          saving.then((result) => { stop(); resolve({ result }); }, (error) => { stop(); resolve({ error }); });
        });
        const { update } = outcome;
        let acknowledged = update?.source === 'saved' && sameContext(update.context, ack) && update;
        if (update && !acknowledged) {
          // Failed or timed out at the entry generation: main's fact and its confirmed receipt (the record may remap).
          if (update.source === 'saved' || !sameContext(update.context, owner.context) || !copyLive(a)) return changed;
          note(update); refreshSessionRecord();
          return { copyFailed: update.sourceFact || 'Couldn’t write the project' };
        }
        if (!update) {
          // Without an update only main's session decides: this revision committed at exactly entry + 1 is the copy, the
          // entry generation with main's error is that error, and anything else claims nothing.
          const session = await lifecycle.getProjectSession().catch(() => null);
          if (sameContext(session?.context, ack) && session.latestSource?.snapshotRevision === revision && sameContext(session.latestSource.context, ack)) acknowledged = session;
          else return sameContext(session?.context, owner.context) && outcome.error && copyLive(a) ? { copyFailed: outcome.error } : changed;
        }
        a.accepted = ack.targetGeneration;
        if (!copyLive(a)) return changed;
        // Sticky from here: a later export result never rolls any of this back.
        sessionContext.current = acknowledged.context;
        note(update);
        applySavedSource(acknowledged.location, source, acknowledged.canonicalProject || outcome.result?.canonicalProject);
        setSaveState(savedState(), { user: true });
        attachExport(saving);
        refreshSessionRecord();
        if (direct) announceAction('Saved copy · editing “' + projectFolderName(acknowledged.location) + '”');
        return { copied: true };
      });
    }, [announceAction, applySavedSource, attachExport, checkpointChannel, copyLive, editStore, enqueuePersistence, lifecycle, materializeProject, nextSnapshotRevision, refreshSessionRecord, setSaveState]);
    // The form's own Save copy: refused before any transition or IPC unless its submission and owner are still current.
    const submitCopy = useCallback((copyTo, owner, current) => {
      if (projectTransitionRef.current) return Promise.resolve({ busy: true });
      if (!current() || !ownsCopy(owner)) return Promise.resolve({ copyFailed: 'The project changed' });
      if (!flushProjectDraft()) return Promise.resolve({ blocked: 'invalid' });
      flushSync(() => finishEdit());
      const transition = takeTransition('copy', { label: 'Saving…' });
      return copyBody(copyTo, owner, transition, current, true).finally(() => releaseTransition(transition));
    }, [copyBody, finishEdit, flushProjectDraft, ownsCopy, releaseTransition, takeTransition]);

    // ---- departure (close, quit, reload, install) and startup ----
    const recoveredFromRef = useRef(recoveredFrom); recoveredFromRef.current = recoveredFrom;
    const departureDeps = useRef(null);
    departureDeps.current = {
      api: lifecycle, readSession: readBoundSession, channel: checkpointChannel, transitionRef: projectTransitionRef, takeTransition, releaseTransition,
      enqueue: enqueuePersistence, invalidateScheduledAutosave, scheduleAutosave, finishEdit, flushProjectDraft, nextRevision: nextSnapshotRevision,
      capture: () => ({ project: projectRef.current, editRevision: editStore.getRevision(), draftGeneration: draftInputGeneration.current, materialized: materializeProject(),
        epoch: documentEpoch.current, sourceSaves: sourceSaves.current }),
      // The document now loaded, without materializing it (Manage… after a departure opens only for the same one).
      documentEpoch: () => documentEpoch.current,
      stayedCurrent: (source) => projectPersistenceStayedCurrent(source, { project: projectRef.current, editRevision: editStore.getRevision(), draftGeneration: draftInputGeneration.current }),
      applySavedSource: (update, source) => {
        applySavedSource(update.location, source, update.canonicalProject);
        refreshSessionRecord();
        setSaveState(savedState());
      },
      // A departure whose own source write failed leaves this document unsaved, so the chip says so with the sheet's
      // fact and the usual Retry; its recovery copy is a separate fact. Nothing applies to a document loaded since the
      // drain froze the model, and the failure never replaces a source save confirmed after that.
      sourceFailed: (terminal, source) => {
        if (source?.epoch !== documentEpoch.current) return;
        const recovery = recoveryOutcome(terminal);
        if (recovery) setRecoveryState(recovery);
        // Untitled and recovered drafts already read Not saved / Recovered.
        if (source.sourceSaves !== sourceSaves.current || (terminal.source === 'unavailable' && !projectLocationRef.current?.folderPath)) return;
        setSaveState({ status: 'error', error: terminal.source === 'failed' && terminal.sourceFact ? terminal.sourceFact : sourceFact(terminal, Boolean(recoveredFromRef.current)),
          sourceChange: sourceChangeOf(terminal) });
      },
      // After a failed startup detach this window holds no save target of its own: a departure declines (nothing is
      // written into the previous source) and Projects says how to continue, Open or New, which take a target.
      checkpointTargetReady: (context) => {
        if (startupSettled.current) return sameDocument(sessionContext.current, context);
        if (startupDetachFailed.current) setProjectsDialog({ mode: 'list', returnFocus: null, notice: { blocked: 'no-target', message: 'Open or create a project before leaving' } });
        return false;
      },
      nothingToSave: () => !projectLocationRef.current?.folderPath && !recoveredFromRef.current && !dirtyRef.current && !hasProjectInputDraft() && !editStore.getSnapshot(),
      attachExport, restored: () => Boolean(recoveredFromRef.current), isUntitled: () => !projectLocationRef.current?.folderPath && !recoveredFromRef.current,
    };
    const departure = useProjectDeparture(departureDeps);
    // Closing a stalled install hands editing back for the exact main-authored attempt the panel showed and this
    // document's context; main revokes that attempt's approval before it answers accepted. The answer is returned, so
    // the panel stays until then. A build without the durability bridge keeps its old close; this one never skips it.
    const appUpdateStateRef = useRef(appUpdates.state); appUpdateStateRef.current = appUpdates.state;
    const appUpdatesKnownRef = useRef(appUpdates.known); appUpdatesKnownRef.current = appUpdates.known;
    const resumeEditingAfterInstall = useCallback(async (attemptId) => {
      const api = window.bordeauxAPI;
      if (!lifecycle) return { accepted: true };
      if (typeof api.noteProjectEditingResumed !== 'function' || !attemptId) return { accepted: false, fact: 'This version can’t return to editing safely' };
      const epoch = documentEpoch.current, session = await lifecycle.getProjectSession();
      const shown = appUpdateStateRef.current;
      // A newer attempt, phase or document makes this Close obsolete; it never answers for whatever appeared meanwhile.
      if (epoch !== documentEpoch.current || shown?.phase !== 'installing' || !shown.installStalled || shown.installAttemptId !== attemptId) return { stale: true };
      const result = await api.noteProjectEditingResumed(session.context, attemptId);
      return result?.accepted === true ? { accepted: true } : { accepted: false, fact: 'Bordeaux is still installing this update' };
    }, [lifecycle]);
    departureRef.current = departure;
    // Listeners first (the checkpoint channel already exists), then the handshake; only an accepted handshake arms
    // the unload fence. Without it main cannot gate this window, and nothing here claims protection.
    useEffect(() => {
      if (!lifecycle || typeof lifecycle.onProjectDeparture !== 'function') return undefined;
      let alive = true, disarm = null;
      const offRequest = lifecycle.onProjectDeparture((request) => departureRef.current.onRequest(request));
      const offCancelled = lifecycle.onProjectDepartureCancelled?.((requestId) => departureRef.current.onCancelled(requestId));
      return () => { alive = false; offRequest?.(); offCancelled?.(); };
    }, [lifecycle]);
    // Ready is registered for this frame once startup has settled (listeners are already attached).
    useEffect(() => {
      if (!lifecycle || startup !== 'done' || typeof lifecycle.setProjectLifecycleReady !== 'function') return undefined;
      let alive = true, disarm = null;
      void Promise.resolve(lifecycle.getProjectSession()).then((session) => lifecycle.setProjectLifecycleReady(session.context, true)).then((result) => {
        if (alive && result?.accepted) disarm = departureRef.current.armUnloadFence();
      }, () => undefined);
      return () => { alive = false; disarm?.(); };
    }, [lifecycle, startup]);
    // The robot's own page has no handshake, only the browser's prompt, shown while edits are unsaved.
    useEffect(() => SERVED_BY_ROBOT && dirty ? departureRef.current.armUnloadFence() : undefined, [dirty]);
    // A startup sheet never stacks on another modal. It waits while the update panel is visible, any other dialog is up,
    // or a project transition runs, then opens once. While main's first update state is still pending it waits briefly
    // (main answers from memory); a failed query opens at once. Past that wait the sheet opens without treating the update
    // as hidden: a panel that becomes visible later waits for this sheet to close (AppUpdateDialog). A document loaded since
    // startup retires it; an offer whose copies were shown meanwhile (offer tokens record only rendered rows) is not
    // repeated, while a failed-recent or first-use sheet always still opens.
    const startupSheet = useRef(null), menuSheet = useRef(null), projectsDialogRef = useRef(projectsDialog);
    projectsDialogRef.current = projectsDialog;
    const [startupSheetQueued, setStartupSheetQueued] = useState(0);
    useEffect(() => {
      if (!startupSheet.current && !menuSheet.current) return undefined;
      // A held Projects/New request (showProjects) presents after the startup sheet, once no other sheet is up.
      const tryMenu = () => {
        const queued = menuSheet.current;
        if (!queued) return true;
        if (queued.epoch !== documentEpoch.current) { menuSheet.current = null; return true; }
        if (projectTransitionRef.current || (!projectsDialogRef.current && otherSheetUp())) return false;
        menuSheet.current = null;
        presentProjects(queued.mode, queued.notice, queued.focusRecordId);
        return true;
      };
      const tryOpen = () => {
        const queued = startupSheet.current;
        if (!queued) return tryMenu();
        if (queued.epoch !== documentEpoch.current) { startupSheet.current = null; return tryMenu(); }
        const updatesUnknown = appUpdatesKnownRef.current === 'pending' && Date.now() - queued.at < 1500;
        if (updatesUnknown || projectTransitionRef.current || projectsDialogRef.current || otherSheetUp()) return false;
        startupSheet.current = null;
        const listing = queued.request.recoveries;
        if (queued.offerOnly && !unofferedRecoveries(Array.isArray(listing?.entries) ? listing.entries : [], readOfferedRecoveries()).length) return tryMenu();
        setProjectsDialog(queued.request);
        return !menuSheet.current;
      };
      if (tryOpen()) return undefined;
      const timer = setInterval(() => { if (tryOpen()) clearInterval(timer); }, 150);
      return () => clearInterval(timer);
    }, [startupSheetQueued, appUpdates.state, appUpdates.known, projectsDialog, projectTransition, presentProjects]);
    // Startup: main's bounded, discriminated result. Every non-opened outcome is a blank, protected Untitled (never the
    // demo) with the sheet that explains it: recovered edits first, a failed recent row, or first-use New.
    useEffect(() => {
      if (startup !== 'pending') return undefined;
      let alive = true;
      const api = window.bordeauxAPI;
      void (async () => {
        // Main probes read-only under this transition; an opened probe is adopted (activated) only under the same
        // ownership, so a slow start can never activate a source beneath an editable Untitled. (Taken after the effect
        // returns, since taking ownership renders synchronously.)
        await null;
        if (!alive) return;
        const transition = takeTransition('startup');
        let result, opened = null, detach = null, startContext = null;
        try {
          await transition.ready;
          startContext = (await api.getProjectSession()).context;
          result = await api.getProjectStartup({ context: startContext, transition: transition.token });
          if (result.status === 'opened') {
            opened = result.needsAdoption && typeof api.adoptProjectStartup === 'function' ? await api.adoptProjectStartup(result.startupId, transition.token) : result.opened;
          }
        } catch (error) {
          opened = null;
          result = { ...(result || {}), status: 'unavailable', reason: 'error', recent: result?.status === 'unavailable' ? result.recent : null, fact: firstFact(error) };
        }
        try {
          // The probe is read-only, and a reload keeps main's previous target. Any non-opened, thrown or failed-adoption
          // start detaches under the original startup context and token (cancelling first would end the token), and only
          // then does the blank document exist; ownership ends after it is loaded.
          if (!opened?.project && alive && projectTransitionRef.current === transition) detach = startContext && transition.token ? await detachStartup(startContext, transition.token) : { ok: false, fact: 'Startup didn’t begin' };
          if (!alive) return;
          if (opened?.project) {
            projectLocationRef.current = opened.location || null;
            setProjectLocation(opened.location || null);
            setSaveState({ status: opened.location?.projectPath ? 'saved' : 'draft', error: '' });
            loadProject(opened.project, opened.location, { session: opened.session });
          } else {
            projectLocationRef.current = null;
            setProjectLocation(null);
            setSaveState({ status: 'idle', error: '' });
            loadProject(blankProject(), null, { session: detach?.session });
          }
        } finally { releaseTransition(transition); }
        invalidateScheduledAutosave();
        // Checkpoints start only for an adopted source or a verified detached blank document.
        startupSettled.current = Boolean(opened?.project || detach?.ok);
        startupDetachFailed.current = !startupSettled.current;
        const listing = result.recoveries && Array.isArray(result.recoveries.entries) && !result.recoveries.error ? result.recoveries : null;
        const offer = listing ? unofferedRecoveries(listing.entries, readOfferedRecoveries()) : [];
        const failedRecent = result.status === 'unavailable' && result.recent?.id ? result.recent.id : null;
        const request = offer.length ? { mode: 'list', recoveries: result.recoveries, startup: { focus: 'recovery', recentId: failedRecent, announce: failedRecent ? 'Last project couldn’t open' : '' } }
          : opened?.project ? null
          // First use only for a real first start: not when recovery listing failed or main is resuming after a crash.
          : result.status === 'none' && listing && !result.resuming && detach?.ok ? { mode: 'new', firstUse: true, recoveries: result.recoveries }
          : { mode: 'list', recoveries: result.recoveries, startup: { focus: failedRecent ? 'recent' : 'search', recentId: failedRecent,
            announce: detach && !detach.ok ? 'Couldn’t start a new project · ' + detach.fact : failedRecent ? 'Last project couldn’t open' : result.status === 'none' ? '' : result.fact ? 'Couldn’t open the last project · ' + firstFact(result.fact) : 'Couldn’t check recent projects' } };
        setStartup('done');
        // The sheet is queued for this exact document and opens once no other modal (the update panel first) is up.
        if (request) {
          startupSheet.current = { request: { ...request, returnFocus: null, ...(detach && !detach.ok ? { notice: { blocked: 'no-target', message: detach.fact + ' · Open or create a project' } } : {}) },
            epoch: documentEpoch.current, at: Date.now(), offerOnly: Boolean(offer.length && opened?.project) };
          setStartupSheetQueued((count) => count + 1);
        }
      })();
      return () => { alive = false; };
    // Startup runs once per mounted window.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const requestProblem = (pathId) => {
      const request = { pathId, done: () => setProblemRequest((current) => current === request ? null : current) };
      setProblemRequest(request);
    };
    /** Opens a path from a save or export warning, at the problem it names. */
    const showPathNow = useRef(null);
    showPathNow.current = (pathId) => {
      const index = projectRef.current.paths.findIndex((path) => path.id === pathId);
      if (index < 0 || !flushProjectDraft()) return;
      // A compared route on the field would stand in for this path's own problems.
      setComparison(null); setActive(index); setPage('plan');
      requestProblem(pathId);
    };
    const showPath = useCallback((pathId) => showPathNow.current(pathId), []);
    const onExportBdx = useCallback(async (pathId) => {
      if (!flushProjectDraft()) return;
      if (!window.bordeauxAPI?.exportBdx) { setExportError('BDX export is available in the Bordeaux desktop app.'); return; }
      const selected = typeof pathId === 'string' ? pathId : docRef.current?.id;
      if (!selected) { setExportError('Select a path before exporting BDX.'); return; }
      setExportError(''); setBdxNotice('');
      setRobotProjectState((current) => ({ ...current, operation: 'export' }));
      try {
        const result = await window.bordeauxAPI.exportBdx(materializeProject(), selected);
        if (result?.showPathId) showPath(result.showPathId);
        if (result?.exported) setBdxNotice({ collisions: result.collisions, detail: 'Saved ' + result.relativePath + ', ' + countOf(result.sampleCount, 'sample') + ', ' + countOf(result.eventCount, 'event') + '. Local export complete; robot code checks compatibility before execution.' });
      } catch (error) { setExportError(operationErrorMessage(error)); }
      finally { setRobotProjectState((current) => ({ ...current, operation: null })); }
    }, [flushProjectDraft, materializeProject]);

    const onExportRoutine = useCallback(async () => {
      if (!flushProjectDraft()) return;
      if (!window.bordeauxAPI?.exportRoutine) { setExportError('Routine export is available in the Bordeaux desktop app.'); return; }
      const snapshot = materializeProject();
      if (!snapshot.activeRoutineId) { setExportError('Select a routine before exporting.'); return; }
      setExportError(''); setBdxNotice('');
      setRobotProjectState((current) => ({ ...current, operation: 'export' }));
      try {
        const result = await window.bordeauxAPI.exportRoutine(snapshot, snapshot.activeRoutineId);
        if (result?.showPathId) showPath(result.showPathId);
        if (result?.exported) setBdxNotice({ kind: 'routine', collisions: result.collisions, detail: 'Saved ' + result.relativePath + ', ' + countOf(result.nodeCount, 'step') + ', ' + countOf(result.pathCount, 'embedded path') + '. Local export complete; robot code checks compatibility before execution.' });
      } catch (error) {
        const routine = snapshot.routines.find((item) => item.id === snapshot.activeRoutineId);
        const broken = snapshot.paths.find((path) => routinePathIds(routine).has(path.id) && times[path.id]?.status === 'error');
        setExportError(broken ? { label: routine.name + ' wasn’t exported. Fix ' + broken.name + ' first', detail: operationErrorMessage(error), pathId: broken.id } : operationErrorMessage(error));
      }
      finally { setRobotProjectState((current) => ({ ...current, operation: null })); }
    }, [flushProjectDraft, materializeProject, showPath, times]);

    useEffect(() => {
      // Native menus exist only on the desktop; a web host has none.
      if (typeof window.bordeauxAPI?.onMenuCommand !== 'function') return undefined;
      const api = window.bordeauxAPI;
      return api.onMenuCommand(({ command, payload }) => {
        // A project transition owns the window; native commands are ignored until it ends.
        if (projectTransitionRef.current) return;
        if (command === 'new-project') showProjects('new');
        else if (command === 'show-projects') showProjects('list');
        else if (command === 'open-project') void switchFromMenu(() => api.openProject());
        else if (command === 'open-project-file') void switchFromMenu(() => api.openProjectFile());
        else if (command === 'open-folder') void switchFromMenu(() => api.openProjectFolder());
        else if (command === 'open-recent') void switchFromMenu(() => api.openRecentProjectById(payload));
        else if (command === 'save-project') void requestSaveCopy(false);
        else if (command === 'save-project-as') void requestSaveCopy();
        else if (command === 'export-bdx') void onExportBdx();
        else if (command === 'export-routine') void onExportRoutine();
        else if (command === 'robot-link') void linkRobotProject();
        else if (command === 'robot-build') void buildRobotCatalog();
      });
    }, [showProjects, switchFromMenu, requestSaveCopy, onExportBdx, onExportRoutine, linkRobotProject, buildRobotCatalog]);
    // The native menu owns ⌘O/⌘N in the desktop app; this covers the browser renderer. Opening twice is harmless.
    // Capture, because the library and form fields stop their own key events from bubbling.
    useEffect(() => {
      const onKey = (event) => {
        const command = keyCommand(event, { pathsPage: page === 'plan', routinesPage: page === 'auto' });
        // Capture only this view shortcut so library row key ownership cannot swallow it.
        if (command === 'view.focusField'
          && !event.repeat && !event.isComposing && !event.defaultPrevented && !event.target.isContentEditable
          && !event.target.closest?.('textarea,select,input:not([type="range"]),[role="textbox"]')
          && !document.querySelector('dialog:modal,[role="dialog"][aria-modal="true"],[role="menu"],[popover]:popover-open')) {
          event.preventDefault();
          toggleFieldFocus();
          return;
        }
        if (event.isComposing || event.defaultPrevented) return;
        if ((command !== 'project.list' && command !== 'project.new') || document.querySelector('dialog:modal')) return;
        event.preventDefault();
        showProjects(command === 'project.new' ? 'new' : 'list');
      };
      window.addEventListener('keydown', onKey, true);
      return () => window.removeEventListener('keydown', onKey, true);
    }, [showProjects, page, toggleFieldFocus]);
    const projectFolder = projectLocation?.folderPath || null;
    const projectStatus = saveState.status === 'error' && !saveState.retryExport ? 'failed'
      : !projectFolder ? (recoveredFrom ? 'recovered' : 'unsaved') : saveState.status === 'saving' || dirty ? 'saving' : 'saved';
    const retrySave = () => saveState.retryExport || saveState.retrySave ? saveProject(saveState.retrySaveAs === true) : scheduleAutosave(true, { user: true });
    const savedPaths = useMemo(() => pathExportNotice(saveReport), [saveReport]);
    const projectChip = h(ProjectChip, { key: projectKey, name: projectFolderName(projectLocation) || project.name, folderPath: projectFolder, status: projectStatus,
      writing: saveState.status === 'saving' || saveState.writing === true, saveError: saveState.error, attempt: saveState.attempt,
      sourceChange: saveState.sourceChange, reloadError: saveState.reloadError, reloadKept, notice: actionNotice,
      showFailure: showFailure && showFailure.epoch === documentEpoch.current && showFailure.generation === saveStateEpoch.current ? showFailure : null,
      recovery: recoveryState, recoveredFrom, bdxPending, bdxError: saveState.status === 'error' && saveState.retryExport ? saveState.error : '', bdxDetails: saveState.exportDetails,
      leftOut: savedPaths?.leftOut ? savedPaths : null,
      robotCode: { ...robotProjectState, name: robotProjectState.catalog?.projectName, commands: robotProjectState.catalog?.commands?.length },
      actions: { showPath, projects: () => showProjects('list'), create: () => showProjects('new'), save: () => requestSaveCopy(false), saveCopy: requestSaveCopy,
        retrySave, linkCode: linkRobotProject, refreshCode: refreshRobotProject, rescanCode: typeof window.bordeauxAPI?.inspectLabviewCommands === 'function' ? () => refreshRobotProject(true) : undefined, useCode: useSuggestedRobotCode, recentCode: openRecentRobotProject,
        // Only a host that can build a catalog (the desktop) offers Build; the robot's browser host can't.
        ...(typeof window.bordeauxAPI?.buildRobotCatalog === 'function' ? { buildCode: buildRobotCatalog } : {}), ...(typeof window.bordeauxAPI?.listProjectRecoveries === 'function' ? { manageRecoveries } : {}),
        ...(lifecycle && typeof window.bordeauxAPI?.reloadProjectSource === 'function' ? { reloadSource: () => { void reloadSource(); } } : {}),
        ...(lifecycle && typeof window.bordeauxAPI?.revealProjectSource === 'function' ? { showSource: () => { void showSourceFile(); },
          showFailureSeen: (seen) => setShowFailure((failure) => failure === seen ? null : failure) } : {}),
        ...(reloadKept && typeof window.bordeauxAPI?.listProjectRecoveries === 'function' ? { recoveredEdits: () => showProjects('list', undefined, reloadKept.recordId) } : {}) } });
    const api = window.bordeauxAPI;
    // Main installs only after this window approves start-install, so the update panel always becomes visible while the
    // pending sheet is up, and it waits for every other modal (AppUpdateDialog). Once main shows that exact attempt
    // installing, the panel's own modal is the fence and owns the stalled Close (opened in the same commit that unmounts the
    // pending sheet); finish-handoff keeps the pending sheet.
    const departureUpdate = departure.view?.phase === 'approved' ? departure.view.request.update : null;
    const updatePanelOwnsDeparture = projectTransition?.owner === 'departure' && departureUpdate?.continuation === 'start-install'
      && appUpdates.state?.phase === 'installing' && appUpdates.state.installAttemptId === departureUpdate.attemptId;
    const projectsSheet = projectsDialog ? h(ProjectsDialog, { request: projectsDialog, onClose: closeProjects, pending: projectTransition, queuedDeparture: departure.queued,
      current: { name: projectFolderName(projectLocation) || project.name, folderPath: projectFolder, projectPath: projectLocation?.projectPath || null,
        ...(projectLocation?.legacyFile ? { legacyFile: projectLocation.legacyFile } : {}), recoveryRecordId: sessionRecordId, untitled: !projectFolder && !recoveredFrom },
      actions: {
        listRecent: () => api.listRecentProjects(),
        // The robot's browser host lists the projects stored on the robot: there is no local list to edit, no folder or file
        // picker, and one fixed place for new projects.
        ...(typeof api?.removeRecentProject === 'function' ? { removeRecent: (id) => api.removeRecentProject(id) } : {}),
        // Show in Finder/Explorer: main resolves a recent by its stable id, and an unlisted current project only for the exact
        // context (target generation included) shown when it was chosen, so a retarget meanwhile reveals nothing. A
        // displayed path is never sent.
        ...(typeof api?.revealRecentProject === 'function' ? { revealRecent: (id) => api.revealRecentProject({ id }),
          ...(typeof api.getProjectSession === 'function' ? { revealCurrent: async () => {
            const context = sessionContext.current, session = await api.getProjectSession();
            return sameContext(context, session?.context) && sessionContext.current === context ? api.revealRecentProject({ current: context }) : { revealed: false, code: 'stale', fact: 'The project changed' };
          } } : {}) } : {}),
        creationDefaults: () => api.getProjectCreationDefaults(),
        ...(typeof api?.chooseProjectParentDirectory === 'function' ? { chooseParent: (current) => api.chooseProjectParentDirectory(current) } : {}),
        openRecent: (id, options) => switchProject(() => api.openRecentProjectById(id), options),
        ...(typeof api?.openProjectFolder === 'function' ? { openFolder: (options) => switchProject(() => api.openProjectFolder(), options) } : {}),
        ...(typeof api?.openProjectFile === 'function' ? { openFile: (options) => switchProject(() => api.openProjectFile(), options) } : {}),
        // Only the robot and the current path's limits carry over; paths, routines, commands and links never do.
        create: ({ name, parentDirectory, sameRobot }, options) => switchProject(() => api.createNamedProject({ name, parentDirectory,
          ...(sameRobot ? { template: { robot: projectRef.current.robot, ...(docRef.current?.constraints ? { constraints: docRef.current.constraints } : {}) } } : {}) }), options),
        // Save copy: the form's owner is this exact document as main has it now (like any explicit save, only once startup
        // has settled with this window's own target); its defaults are read-only suggestions. An older bridge or the browser
        // has no copy form (as for the menu and chip): a block's Save… and Save copy… stay the picker inside its switch.
        ...(typeof lifecycle?.getProjectCopyDefaults === 'function' ? {
          copyOwner: async () => {
            if (!startupSettled.current) throw showNoSaveTarget();
            return { epoch: documentEpoch.current, context: (await readBoundSession()).context };
          },
          ownsCopy, copyDefaults: async (request) => api.getProjectCopyDefaults(request), copy: submitCopy, copyInside: copyBody,
        } : { save: () => saveProject(false), saveCopy: () => saveProject(true) }),
        // A blocked switch's changed document: main reveals only a managed file of this exact project.
        ...(lifecycle && typeof api?.revealProjectSource === 'function' ? { revealSource: (file, current) => { const epoch = documentEpoch.current; return showProjectSource(api, file, sessionContext.current, () => epoch === documentEpoch.current && current()); } } : {}),
        // Recovered edits: listed read-only; restore goes through the same owner as Open and loads detached.
        ...(typeof api?.listProjectRecoveries === 'function' ? {
          listRecoveries: (options) => options ? api.listProjectRecoveries(options) : api.listProjectRecoveries(),
          restoreRecovery: (id, options) => switchProject(async () => { const session = await api.getProjectSession(); return api.restoreProjectRecovery(session.context, id); }, options),
          revealRecovery: (id) => api.revealProjectRecovery(id),
          recoveriesShown: (displayed, known) => rememberOfferedRecoveries(displayed, known),
          recoveryCapacity: noteRecoveryCapacity,
          // Manage reads this window's own copy from main's session as it lists (reuse can change it).
          currentRecoveryId: async () => (await api.getProjectSession())?.recoveryRecordId || null,
        } : {}),
        // Discard: main reserves the displayed copy for this session's exact context; the second, separate press sends
        // that same context, so a document switched meanwhile fails closed in main.
        ...(typeof api?.prepareProjectRecoveryDiscard === 'function' && typeof api?.discardProjectRecovery === 'function' ? {
          prepareDiscard: async (id) => { const session = await api.getProjectSession(); return { ...(await api.prepareProjectRecoveryDiscard(session.context, id)), context: session.context }; },
          discard: (token, context) => api.discardProjectRecovery(context, token),
        } : {}),
      } }) : projectTransition && !updatePanelOwnsDeparture && (projectTransition.owner !== 'departure' || departure.view?.phase !== 'choosing' && departure.view?.phase !== 'save-copy')
        && h(ProjectPending, { phase: projectTransition.phase, queuedDeparture: departure.queued,
          // Once a departure is approved the window is only waiting to go; say that, not "Saving…".
          label: departure.view && (departure.view.phase === 'approving' || departure.view.phase === 'approved') ? departureCopy(departure.view.request.reason).leaving : projectTransition.label || '' });
    const departureSheet = departure.view && (departure.view.phase === 'choosing' || departure.view.phase === 'save-copy') && h(ProjectDeparture, {
      reason: departure.view.request.reason, subject: projectFolderName(projectLocation) || project.name, outcome: departure.view.outcome, step: departure.view.step,
      pending: departure.view.phase === 'save-copy' ? 'save-copy' : null, saveCopyFact: departure.view.saveCopyFact,
      onKeepEditing: departure.keepEditing, onSaveCopy: departure.saveCopy, onLeave: departure.leave, onDiscardStep: departure.discardStep, onDiscard: departure.discard,
      onManage: typeof window.bordeauxAPI?.listProjectRecoveries === 'function' ? () => departure.manageRecoveries(manageRecoveries) : undefined });
    const departureHint = departure.hint && h(DepartureHint, { anchor: departure.hint.anchor, reason: departure.hint.reason, onDismiss: departure.dismissHint });

    // Escape on the field, and on the closed command chooser, clears the selection on a current plan.
    const escapeSelection = () => {
      if (page !== 'plan' || !derivationCurrent) return false;
      setTool('select'); setHeadMenu(null); setWaypointPreviewRequest(null); select(null, -1);
      return true;
    };
    useEffect(() => {
      const onKey = (e) => {
        if (e.defaultPrevented || document.querySelector('dialog:modal, [role="dialog"][aria-modal="true"]')) return;
        if (e.isComposing || e.keyCode === 229 || e.target.closest?.('[role="menu"],[role="listbox"]')) return;
        const matches = e.target.matches && e.target.matches.bind(e.target);
        const nativeKeyboardControl = e.target.closest?.('button,summary,[role="separator"],[data-role="issue"],[data-problems-control],input[type="range"]');
        // A focused timeline control for the selected object takes the field's nudge, Delete and Escape;
        // Enter and Space still press it, and other buttons keep their native keys.
        const selectionControl = nativeKeyboardControl && sel.kind && e.target.dataset?.selection === sel.kind + ':' + sel.idx
          && (e.key.indexOf('Arrow') === 0 || e.key === 'Delete' || e.key === 'Backspace' || e.key === 'Escape');
        const textEditing = e.target.isContentEditable || (matches && matches('select,textarea,input:not([type="range"])'));
        if (textEditing) return;
        const command = keyCommand(e, { pathsPage: page === 'plan', routinesPage: page === 'auto', editableFocus: textEditing });
        const tool = TOOL_FOR_COMMAND[command];
        if (tool && (tool !== 'lookAt' || canLookAt)) {
          e.preventDefault();
          if (typeof e.target.blur === 'function') e.target.blur();
          setTool(tool);
          return;
        }
        if (command === 'view.grid' || command === 'view.tags' || command === 'view.fit') {
          e.preventDefault();
          if (command === 'view.grid') setShowGrid(s => !s);
          else if (command === 'view.tags') setShowTags(s => !s);
          else setView(FIT);
          return;
        }
        if (e.target.closest?.('.editor-library,.library-divider')) return;
        if (command === 'edit.undo' || command === 'edit.redo') { e.preventDefault(); command === 'edit.redo' ? redo() : undo(); return; }
        // Native controls own navigation and deletion keys during keyboard use.
        if (nativeKeyboardControl && !selectionControl && e.key !== 'Escape') return;
        if (page !== 'plan') return;
        if (!derivationCurrent) return;
        if (e.key.indexOf('Arrow') === 0 && sel.kind) {
          const base = e.shiftKey ? 0.25 : e.altKey ? 0.01 : 0.05;
          let dx = 0, dy = 0;
          if (e.key === 'ArrowUp') dy = base; else if (e.key === 'ArrowDown') dy = -base;
          else if (e.key === 'ArrowRight') dx = base; else if (e.key === 'ArrowLeft') dx = -base;
          if (dx || dy) {
            e.preventDefault();
            if (sel.kind === 'wp') nudgeWp(sel.idx, dx, dy);
            else if (sel.kind === 'rt' || sel.kind === 'em') { const dir = (e.key === 'ArrowRight' || e.key === 'ArrowUp') ? 1 : -1; nudgeFrac(sel.kind, sel.idx, dir * (e.shiftKey ? 0.02 : 0.005)); }
          }
          return;
        }
        if (e.key === 'Escape') escapeSelection();
        else if ((e.key === 'Backspace' || e.key === 'Delete') && sel.kind) {
          e.preventDefault();
          if (sel.kind === 'wp') delWp(sel.idx); else if (sel.kind === 'rt') delTarget(sel.idx); else if (sel.kind === 'em') delMarker(sel.idx); else if (sel.kind === 'cr') delRange(sel.idx);
        }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [undo, redo, sel, delWp, delTarget, delMarker, delRange, select, page, derivationCurrent, nudgeWp, nudgeFrac, playbackStore, canLookAt]);

    // A control clicked with the mouse keeps focus without taking Space from playback.
    useEffect(() => trackFocusModality(), []);
    useEffect(() => {
      // The physical key that started playback, so its release is claimed even if a modifier changed meanwhile.
      let held = null;
      const onDown = (event) => {
        if (!isPlaybackSpace(event, page)) return;
        event.preventDefault(); event.stopPropagation();
        if (held || event.repeat) return;
        held = event.code || event.key;
        if (page === 'plan' && derivationCurrent) playbackStore.toggle();
        else if (page === 'auto' && !run.blocked && run.total > 0) routinePlaybackStore.toggle();
      };
      const onUp = (event) => {
        if (!held || (event.code || event.key) !== held) return;
        held = null; event.preventDefault(); event.stopPropagation();
      };
      const release = () => { held = null; };
      window.addEventListener('keydown', onDown, true); window.addEventListener('keyup', onUp, true); window.addEventListener('blur', release);
      return () => { window.removeEventListener('keydown', onDown, true); window.removeEventListener('keyup', onUp, true); window.removeEventListener('blur', release); };
    }, [page, derivationCurrent, playbackStore, routinePlaybackStore, run.blocked, run.total]);

    const pathIndex = (id) => project.paths.findIndex((path) => path.id === id);
    // A focused draft commits first, so Push (including ⇧⌘P from a field) sends what is shown. An invalid draft keeps focus instead.
    const pushActions = { ...pushController, requestPush: (scope) => { if (!flushProjectDraft()) return; flushSync(() => finishEdit());
      if (scope?.kind === 'paths' && scope.pathIds.some((id) => (projectRef.current.paths.find((path) => path.id === id)?.waypoints?.length || 0) < 2)) return;
      // Committing a field draft blurs it. Give the review a real origin, so cancelling returns to Push, not the page;
      // any other focused control (Push itself, a library row) stays the origin.
      if (!document.activeElement || document.activeElement === document.body) focusIfAvailable(document.querySelector('.push-button'));
      pushController.requestPush(scope); } };
    // Places keep each mode's state: returning from Robot resumes the editor mode as it was, while moving between
    // Paths and Routines goes through the same switches (and draft commits) the library always used.
    const leaveForPage = (next) => { retireDeletion(true); finishEdit(); playbackStore.reset(); routinePlaybackStore.reset(); setPage(next); };
    const onPlace = (place) => {
      if (place === 'robot') { if (page !== 'robot') leaveForPage('robot'); }
      else if (place === 'paths') { if (page === 'robot' && editorPage === 'plan') leaveForPage('plan'); else setActive(activeIdx); }
      else if (page === 'robot' && editorPage === 'auto') leaveForPage('auto');
      else setActiveRoutine(routine.id);
    };
    // Command power estimates belong to the selected robot. Each use edits its own; the Robot page lists them and opens
    // a use in its path or routine.
    const commandPower = {
      project, robotId: selectedRobotId(project), robotName: robots.find((item) => item.selected)?.name || 'Robot', robots, commands: robotCommands,
      changeProject: (change) => { commitFocusedDraft(); setProject(change); },
      // Planning reads estimates through the selected robot's in-memory id; a project that never needed one (a single
      // robot without estimates) gets it before its first estimate, so the estimate plans at once, not after a reload.
      ensureRobotId: () => {
        const current = projectRef.current, id = selectedRobotId(current);
        if (current.robot.id === id) return;
        const next = { ...current, robot: asSelectedRobot(current.robot, id) };
        projectRef.current = next; setProject(next);
      },
      openUse: (location) => {
        if (location.kind === 'routineStep') { setActiveRoutine(location.routineId); setRoutineSel(location.nodeId); return; }
        const index = pathIndex(location.pathId);
        if (index < 0) return;
        setComparison(null); resetForPath(index); setOptimizationOpen(false); setInspectorOpen(true);
        setSel({ kind: 'em', idx: location.markerIndex, ...(location.memberIndex !== undefined ? { member: location.memberIndex } : {}) });
      },
    };
    const renderLibrary = (mode, structure) => h(LibraryRail, {
      key: projectKey + ':' + mode, preferenceKey: libraryPreferenceKey, mode, hidden: mode === 'paths' && fieldFocus, onRestore: toggleFieldFocus, onHide: mode === 'paths' ? toggleFieldFocus : undefined, project, routines,
      activePathId: doc.id, activeRoutineId: routine.id, times, catalog: robotProjectState.catalog, selection: pushSelection,
      onPath: (id) => { const index = pathIndex(id); if (index >= 0) setActive(index); }, onRoutine: setActiveRoutine,
      controller: pushActions,
      deletionNotice: h(DeletionNotice, { notice: deletionNotice, onUndo: undoDeletion, onDismiss: (action) => { if (deletionAction.current === action) retireDeletion(); } }),
      actions: { preflight: preflightDeletion, addPath, appendPath, addRoutine, duplicateRoutine, flipRoutine: setRoutineFlipId, deleteRoutine, renameRoutine, exportPath: onExportBdx,
        duplicatePath: (id) => dupPath(pathIndex(id)), deletePath: delPath, deletePaths: delPaths, renamePath: (id, name) => renamePath(pathIndex(id), name),
        addFolder: addPathFolder, renameFolder: renamePathFolder, deleteFolder: deletePathFolder, arrangePaths, arrangeFolder },
    }, structure);

    const routineFlipSource = page === 'auto' ? routines.find((candidate) => candidate.id === routineFlipId) : null;
    const routineFlipPlan = routineFlipSource && routineFlipSummary(project, routineFlipSource);
    const bandActions = { ...inspActions, renamePath: (name) => renamePath(activeIdx, name), setRangeEnd, addRangeAt, addSlowZone, moveRangeHandle, addMarkerAt, addWaypoint, escapeSelection, setWaypointPositionLink, openPointLinks };
    const selNode = (page === 'auto' && routineSel) ? AUTO.findNode(routine, routineSel) : null;
    const linkNotice = robotLinkNotice(robotProjectState);
    const retireBdxNotice = (shown) => setBdxNotice((current) => current === shown ? '' : current);
    const retireSaveReport = (shown) => setSaveReport((current) => current === shown ? { ...current, seen: true } : current);
    const fieldNotices = [
      linkNotice && { id: 'robot-link', error: true, ...linkNotice,
        action: { label: 'Dismiss', onClick: () => setRobotProjectState((current) => ({ ...current, linkError: '' })) } },
      savedPaths && !saveReport.seen && { id: 'saved-paths', error: savedPaths.leftOut > 0, label: savedPaths.label, detail: savedPaths.detail, dismissKey: saveReport,
        ...(savedPaths.leftOut ? {} : { autoDismissMs: 8000, onExpire: () => retireSaveReport(saveReport) }),
        action: { label: 'Show path', onClick: () => { retireSaveReport(saveReport); showPath(savedPaths.pathId); } } },
      bdxNotice && { id: 'bdx-export', detail: bdxNotice.detail, dismissKey: bdxNotice, ...(bdxNotice.collisions?.length
        ? { label: 'Exported. ' + bdxNotice.collisions[0].name + ' ' + collisionFact(bdxNotice.collisions[0].issues), autoDismissMs: 8000, onExpire: () => retireBdxNotice(bdxNotice),
          action: { label: 'Show path', onClick: () => { retireBdxNotice(bdxNotice); showPath(bdxNotice.collisions[0].id); } } }
        : { label: bdxNotice.kind === 'routine' ? 'Routine exported' : 'BDX exported', autoDismissMs: 5000, action: { label: 'Dismiss', onClick: () => retireBdxNotice(bdxNotice) } }) },
      exportError && { id: 'export', error: true, label: exportError.label || 'Export failed', detail: exportError.detail || exportError,
        action: exportError.pathId ? { label: 'Show path', onClick: () => { setExportError(''); showPath(exportError.pathId); } }
          : { label: 'Dismiss', onClick: () => setExportError('') } },
      applyError && { id: 'optimization-apply', error: true, label: 'Couldn’t apply optimization', detail: 'The path is unchanged. ' + applyError,
        action: { label: 'Dismiss', onClick: () => setApplyError('') } },
      editingFailure && { id: 'planning', error: true, label: 'Couldn’t time this path', detail: editingFailure.message,
        action: { label: 'Try again', onClick: editing.retry } },
      partNotice && { id: 'linked-part', error: Boolean(partNotice.refused), label: partNotice.label, detail: partNotice.detail, dismissKey: partNotice, open: !partNotice.brief,
        ...(partNotice.brief ? { autoDismissMs: 8000, onExpire: () => setPartNotice((shown) => shown === partNotice ? null : shown) } : {}),
        action: { label: 'Dismiss', onClick: () => setPartNotice(null) } },
      lookAtReplaced && lookAtReplaced.entry === history.peekUndo(scopes) && { id: 'look-at', label: lookAtReplacedLabel(lookAtReplaced), detail: lookAtReplacedText(lookAtReplaced),
        action: { label: 'Undo', onClick: undo } },
    ].filter(Boolean);

    const routineNotices = fieldNotices.filter((notice) => ['robot-link', 'saved-paths', 'bdx-export', 'export', 'linked-part'].includes(notice.id));

    if (startup === 'pending' || !derivation.value) {
      return h('main', { className: 'editor-startup', 'aria-busy': true, 'aria-label': 'Preparing editor' },
        h('div', { className: 'editor-startup-toolbar' }),
        h('div', { className: 'editor-startup-body', 'aria-hidden': true },
          h('div', { className: 'editor-startup-library' }), h('div', { className: 'editor-startup-field' }), h('div', { className: 'editor-startup-inspector' })));
    }

    return h('div', { className: 'app' },
      h(AppUpdateDialog, { state: appUpdates.state, ownsDeparture: updatePanelOwnsDeparture, ...appUpdates.actions, onEditingResumed: resumeEditingAfterInstall }),
      pointLinks && h(PointLinksDialog, { project, request: pointLinks, onApply: applyPointLink, onClose: closePointLinks }),
      flipRequest?.id === doc.id && flipRequest.epoch === documentEpoch.current && page === 'plan' && h(PathFlipDialog, {
        pathName: doc.name, defaultCopyName: uniquePathName(doc.name + ' flipped'),
        canReplace: linkedPathIds(project, doc.id).length === 1,
        onCancel: closeFlip, onConfirm: applyFlip,
      }),
      routineFlipSource && h(RoutineFlipDialog, {
        routineName: routineFlipSource.name, defaultName: uniqueRoutineName(routineFlipSource.name + ' flipped'),
        pathCount: routineFlipPlan.paths.length, reviewCount: routineFlipPlan.needsReview, generatedCount: routineFlipPlan.generated, savedPreviewCount: routineFlipPlan.savedPreviews,
        onCancel: () => setRoutineFlipId(null), onConfirm: applyRoutineFlip,
      }),
      h(Panels.Toolbar, { page, onPlace, project: projectChip, onUndo: undo, onRedo: redo,
        push: page !== 'robot' && h(PushControl, { place: page === 'auto' ? 'routines' : 'paths', paths: project.paths, selection: pushSelection, activeRoutine: routine, controller: pushActions, robotName: SERVED_BY_ROBOT || !listed ? undefined : robots.find((item) => item.selected)?.name }),
        canUndo: history.canUndo(scopes), canRedo: history.canRedo(scopes),
        optimizationOpen, toggleOptimization,
        updateState: appUpdates.state, onOpenUpdates: () => window.bordeauxAPI?.setAppUpdatesVisible(true), onInstallUpdate: appUpdates.actions.onInstall, onCheckUpdates: appUpdates.actions.onCheck,
        appSettings: h(AppSettings, { unitSystem, setUnitSystem, updateState: appUpdates.state,
          onOpenUpdates: () => window.bordeauxAPI?.setAppUpdatesVisible(true), onCheckUpdates: appUpdates.actions.onCheck, onCloseUpdates: appUpdates.actions.onClose }) }),
      h(RobotPushDialog, { controller: pushController, onExportBdx }),
      h(RobotPullDialog, { pull: robotPull }),
      projectsSheet, departureSheet, departureHint,
      h(DiagnosticBundleDialog, { getProject: materializeProject, targetSelector: '.robot-connection-diagnostics', onOpen: pushController.close, renderKey: pushController.open + ':' + pushController.phase,
        // Its trigger lives in the closed connection dialog; return to what opened that dialog instead.
        onClose: () => pushController.returnFocus() || focusIfAvailable(document.querySelector('.push-menu-trigger')) || focusIfAvailable(document.querySelector('.push-button')) }),
      // Over the page, below the toolbar, so the Robot page does not shift.
      page === 'robot' && linkNotice && h('div', { className: 'field-notices', style: { top: 52 } }, h(FieldStatus, { notices: fieldNotices.filter(notice => notice.id === 'robot-link') })),
      page === 'robot'
        ? h('main', { className: 'page-main' }, h(RobotPage, { robot, setRobot, power: commandPower, unitSystem, mcpEnabled, robots, partUses: countPartUses(project.paths), ...robotActions, connection: pushController, deployTarget,
          // A focused draft commits first, so the review compares what the page shows.
          onPull: robotPull.available ? () => { if (flushProjectDraft()) robotPull.start(); } : undefined,
          fallbackHost: listed ? undefined : pushController.pairing?.endpoint?.host, agentProposal: agentProposal && agentProposal.operation === 'configureRobot' ? agentProposal : null, onApplyProposal: applyAgentProposal, onRejectProposal: rejectAgentProposal }))
        : page === 'auto'
        ? h('main', { className: 'stage stage-auto' },
            renderLibrary('routines', null),
            h('div', { ref: setRoutineSourceHost, className: 'rt-source-host' }),
            h(RoutineWorkspace, {
              routine,
              flow: h(RoutinePanelPlayback, { key: routine.id, embedded: true, issues: routineIssues, collapsedIds: routineCollapsed[projectKey + ':' + routine.id] || [], onCollapsedIdsChange: (ids) => setRoutineCollapsed((current) => ({ ...current, [projectKey + ':' + routine.id]: ids })), store: routinePlaybackStore, routine, routines: project.routines, run, paths: project.paths, pathFolders: project.pathFolders, pathTimes: times, selId: routineSel, onSelect: selectRoutineStep, acq, catalog: robotProjectState.catalog, sourceHost: routineSourceHost, sourceApi: routineSource, traceRoutine, robot, onPathPreview: setRoutinePathPreview, onSlotChange: setRoutineSlot }),
              field: h(React.Fragment, null,
                h(RoutineFieldPlayback, { store: routinePlaybackStore, run, selectedId: routineSel, routineGhost: routinePathPreview, doc, derived, sel: { kind: null, idx: -1 }, tool: 'select', view, setView, alliance, showGrid, showTags, robot, drive: robot.drive, accent, metric, actions: autoFieldActions }),
                h(Panels.ViewControls, { zoomPct, zoomBy, onFit, showGrid, setShowGrid, showTags, setShowTags })),
              // Pending plans are loading; anything else blocking the preview is a fact with its reason, never "Planning…".
              status: h(React.Fragment, null,
                routineNotices.length > 0 && h('div', { className: 'routine-export-notices' }, h(FieldStatus, { notices: routineNotices })),
                run.blocked && h('div', { className: 'routine-status ' + (run.planningStatus === 'pending' || run.planningStatus === 'idle' ? 'planning' : 'error'), role: run.planningStatus === 'pending' || run.planningStatus === 'idle' ? 'status' : 'alert' },
                h('span', { className: 'routine-status-icon' }, h(UI.Icon, { name: run.planningStatus === 'pending' || run.planningStatus === 'idle' ? 'route' : 'info', size: 14 })),
                h('div', { className: 'routine-status-copy' },
                  h('b', null, run.planningStatus === 'error' ? 'Routine planning failed' : run.planningStatus === 'pending' || run.planningStatus === 'idle' ? 'Planning routine trajectories…' : 'Preview unavailable'),
                  run.planningError && h('span', null, run.planningError)))),
              transport: h(RoutineTransportPlayback, { store: routinePlaybackStore, run, routine, selectedId: routineSel, tools: h(RoutineViewTools, { robot, run, routine }) }) }),
            h('aside', { className: 'rail rail-r' + (selNode ? '' : ' collapsed'), 'aria-label': 'Routine step inspector' },
              // An open rail shows a slot while it is open; a closed rail stays closed, so the flow never changes width.
              selNode && routineSlot ? h(SlotInspector, { dest: routineSlot, onClose: () => routineSource.current?.closeAdd() })
              : selNode && h(StepInspector, { power: commandPower, node: selNode, routine, routines: project.routines, issues: routineIssues, paths: project.paths, pathLinks: project.pathLinks, pathFolders: project.pathFolders, pathTimes: times, acq, run, robot, onChangePath: (origin) => routineSource.current?.changePath(selNode.id, origin), robotProject: { ...robotProjectState, link: linkRobotProject } })))
        : h('main', { className: 'stage stage-plan workspace', style: { '--band-height': bandHeight + 'px' } },
            renderLibrary('paths', null),
            h(PathWorkspace, { key: projectKey + ':' + doc.id, rootRef: workColumn, editStore, previewer: editPreviewer, doc, derived, derivedPath: derivation.path,
              robot, field: planningField, plannerId, actions: bandActions, sel, playbackStore, issues: planIssues, timingPending: !comparing && editing.pending,
              stale: !derivationCurrent, flushDraft: flushProjectDraft, metric,
              problemRequest: problemRequest?.pathId === doc.id ? problemRequest : null }, (scene) => h(React.Fragment, null,
            // Ready means the current path's timing has arrived; editing never waits for it.
            h('div', { className: 'fieldcol', 'data-planning-ready': derivationCurrent && !derivation.pending },
              h('div', { style: { display: 'contents' }, inert: derivationCurrent ? undefined : '' },
              h(Panels.ToolRail, { tool, setTool, canLookAt }),
              h(EditablePlaybackField, { ...scene, store: playbackStore, editStore, robot, insertionPreview: waypointPreview, proposalPreviews: agentProposal && agentProposal.status === 'ready' ? agentProposalPreview.previews : [], sel, tool, view, setView, alliance, showGrid, showTags, drive: robot.drive, accent, metric, actions: fieldActions, showHandles: true })),
              h('div', { className: 'field-notices' },
              h(FieldStatus, { key: doc.id, notices: fieldNotices }),
              unfinishedPath && !waypointPreview && tool === 'waypoint' && h('div', { className: 'stage-hint' },
                'Click the field to place the ' + (doc.waypoints.length ? 'next waypoint.' : 'first waypoint.')),
              tool === 'lookAt' && !waypointPreview && h('div', { className: 'insert-preview look-at-pick', inert: derivationCurrent ? undefined : '', role: 'region', 'aria-label': 'Look at a point' },
                h('div', { className: 'insert-preview-copy' },
                  h('b', null, 'Look at a point'),
                  h('span', { role: 'status' }, unfinishedPath ? 'Place two waypoints first, then pick the point.' : 'Click the point the robot should face for the whole path.')),
                h('div', { className: 'insert-preview-actions' },
                  h('button', { type: 'button', onClick: () => setTool('select') }, 'Cancel'),
                  !unfinishedPath && h('button', { className: 'primary', type: 'button', onClick: () => lookAt(nearestHub(doc).center) }, 'Use ' + nearestHub(doc).name))),
              waypointPreview && h('div', { className: 'insert-preview', inert: derivationCurrent ? undefined : '', role: 'region', 'aria-label': 'Preview waypoint insertion' },
                h('div', { className: 'insert-preview-copy' },
                  h('b', null, waypointPreview.pending ? 'Preparing waypoint preview' : waypointPreview.error ? 'Waypoint preview unavailable' : 'Preview waypoint'),
                  h('span', null, waypointPreview.error ? (waypointPreview.error.message || String(waypointPreview.error)) : waypointPreview.message)),
                h('div', { className: 'insert-preview-actions' },
                  h('button', { type: 'button', onClick: () => setWaypointPreviewRequest(null) }, 'Cancel'),
                  h('button', { className: 'primary', type: 'button', disabled: !waypointPreview.derived, onClick: applyWaypointPreview }, waypointPreview.actionLabel || 'Insert waypoint'))),
              agentProposal && h('div', { className: 'insert-preview agent-proposal', inert: derivationCurrent ? undefined : '', role: 'region', 'aria-label': 'Agent path proposal' },
                h('div', { className: 'insert-preview-copy' },
                  h('b', null, agentProposal.operation === 'replace' ? 'Agent repair proposal' : 'Agent path proposal'),
                  h('span', null, agentProposal.intent),
                  h('span', { className: 'agent-proposal-status' }, agentProposal.status === 'ready' ? 'Preview only — the project has not changed.' : agentProposal.status === 'stale' ? 'Stale — the project changed. Ask the agent to regenerate.' : agentProposal.status === 'applied' ? 'Applied as one undoable project change.' : 'Rejected.'),
                  agentProposal.status === 'ready' && h('div', { className: 'agent-candidates', role: 'radiogroup', 'aria-label': 'Agent proposal candidates' }, agentCandidates.map((candidate) => h('button', { key: candidate.id, type: 'button', role: 'radio', 'aria-checked': agentCandidate && candidate.id === agentCandidate.id, className: agentCandidate && candidate.id === agentCandidate.id ? 'selected' : '', onClick: () => setAgentCandidateId(candidate.id) }, candidate.label + (candidate.valid === false ? ', invalid' : candidate.metrics ? ', ' + candidate.metrics.totalTimeS.toFixed(2) + ' s' : '')))),
                  agentCandidate && agentCandidate.metrics && h('span', null, UnitPrefs.format(agentCandidate.metrics.totalDistanceM, 'm', 2) + ', ' + UnitPrefs.format(agentCandidate.metrics.minimumClearanceM, 'm', 2) + ' modeled clearance'),
                  agentCandidate && agentCandidate.valid === false && agentCandidate.rejectionReason && h('span', { className: 'agent-proposal-status' }, 'Blocked: ' + agentCandidate.rejectionReason),
                  agentProposal.status === 'ready' && agentProposal.operation !== 'configureRobot' && agentProposalPreview.pending && h('span', { className: 'agent-proposal-status', role: 'status', 'aria-live': 'polite' }, 'Preparing the selected path preview…'),
                  agentProposal.status === 'ready' && agentProposal.operation !== 'configureRobot' && agentProposalPreview.error && h('span', { className: 'agent-proposal-status', role: 'alert' }, 'Selected path preview unavailable: ' + (agentProposalPreview.error.message || String(agentProposalPreview.error))),
                  agentProposal.recommendationReason && h('span', null, agentProposal.recommendationReason),
                  agentProposal.advisories && agentProposal.advisories.map((notice, index) => h('span', { key: 'advisory-' + index, className: 'agent-proposal-status' }, notice)),
                  agentProposal.blockingIssues && agentProposal.blockingIssues.map((issue, index) => h('span', { key: 'block-' + index, className: 'agent-proposal-status' }, 'Blocked: ' + issue))),
                h('div', { className: 'insert-preview-actions' },
                  agentProposal.status === 'ready' && h('button', { type: 'button', onClick: rejectAgentProposal }, 'Reject'),
                  agentProposal.status === 'ready' && h('button', { className: 'primary', type: 'button', disabled: !agentProposalCanApplyCandidate || (agentProposal.blockingIssues && agentProposal.blockingIssues.length > 0), onClick: applyAgentProposal }, agentProposal.operation === 'replace' ? 'Apply repair' : 'Add path'))),
              ),
              h('div', { className: 'field-view-footer', inert: derivationCurrent ? undefined : '' },
                h(PathHoverReadout, { store: scene.hoverStore, context: scene.hoverContext, tl: scene.tl, metric, derived: scene.derived, doc: scene.fieldDoc, cameras: robot.cameras }),
                h('div', { className: 'field-view-tools' },
                  h(Panels.MetricControl, { metric, setMetric, derived: scene.derived, robot }),
                  h(Panels.ViewControls, { zoomPct, zoomBy, onFit, showGrid, setShowGrid, showTags, setShowTags, onFlip: openFlip, flipDisabled: !doc.waypoints.length })))),
            h(BandDivider, { height: bandHeight, min: BAND_MIN, max: bandMax, onChange: setBandOverride, label: 'Resize timeline' }),
            h(PathBand, { ...scene, robot, sel, project, drive: robot.drive,
              actions: bandActions, edit: { begin: beginEdit, mutate, finish: finishEdit, cancel: cancelEdit, draft: editStore.getSnapshot, flushDraft: flushProjectDraft },
              playbackStore, stale: !derivationCurrent, onFindRoute: findWayAround,
              metric,
              robotProject: { ...robotProjectState, link: linkRobotProject }, moreOpen: inspectorOpen, lookAtPicking: tool === 'lookAt',
              documentKey: projectKey,
              commandPickFor: commandPick && commandPick.documentKey === projectKey && commandPick.pathId === doc.id ? commandPick.markerId : null,
              onMore: () => (inspectorOpen ? closeInspector() : openInspector()) }))),
            h('aside', { className: 'rail rail-r' + (inspectorOpen || optimizationOpen ? '' : ' collapsed'), 'aria-label': optimizationOpen ? 'Path optimization' : 'Path inspector' },
              optimizationOpen ? h(OptimizationPanel, {
                path: doc, paths: project.paths, state: optimizationState, entry: currentSearch, candidate, applied: justApplied,
                collisions: editing.pending ? NO_COLLISIONS : collisionsOf(editing.issues),
                baselineTime, pending: normal.status === 'pending', error: normalError, mode: comparisonMode, unitSystem,
                searchStatus: candidate?.routeSearch?.status, searchReason: candidate?.routeSearch?.reason,
                recovery: normal.errorKind === 'timeout' ? { label: 'Try again', onClick: normal.retry }
                  : { label: 'Edit path', onClick: openInspector },
                onStart: startOptimization,
                onStartAll: () => { setComparison(null); void optimizer.startAll(); }, onCancel: optimizer.cancel,
                onCompare: compareTrajectory, onApply: applyOptimization,
                tab: optimizationTab, onTab: chooseOptimizationTab, onFindHeadings: findHeadings, onApplyHeadings: applyHeadings,
                heading: { result: headingResult, searched: Boolean(currentHeading), blocker: headingBlocker,
                  pending: Boolean(currentHeading?.pending), error: currentHeading?.error || '',
                  applied: headingApplied?.documentKey === projectKey && headingApplied.path === doc },
                onUseDrawnPath: () => commit((path) => {
                  delete path.optimizationNeedsReview;
                  return path;
                }),
                onSelectPath: (id) => { const index = project.paths.findIndex((path) => path.id === id); if (index >= 0) setActive(index); },
                onClose: closeOptimization,
              }) : inspectorOpen
                ? h(ContextInspector, { power: commandPower, project, setWaypointPositionLink, openPointLinks, doc, sel, derived, repairMode: false, pending: false, lookAtPicking: tool === 'lookAt', actions: inspActions, drive: robot.drive, robot, robotProject: robotProjectState, onClose: closeInspector })
                : null),
            headMenu && h(UI.ContextMenu, { x: headMenu.x, y: headMenu.y, items: headMenu.items, returnFocus: headMenu.returnFocus, onClose: () => setHeadMenu(null) })));
  }

  class AppErrorBoundary extends React.Component {
    constructor(props) { super(props); this.state = { error: null }; }
    static getDerivedStateFromError(error) { return { error }; }
    render() {
      if (!this.state.error) return this.props.children;
      return h('main', { className: 'fatal-error', role: 'alert' },
        h('h1', null, 'Bordeaux could not render this project'),
        h('p', null, this.state.error.message || String(this.state.error)),
        h('button', { type: 'button', onClick: () => window.location.reload() }, 'Reload project'));
    }
  }

// Pointer callbacks can finish after selection changes. The edited document's
// identity determines its destination, regardless of a callback's selected index.
function replaceEditedPath(project, edited, partPoints) {
  const index = project.paths.findIndex((item) => item.id === edited.id);
  if (index < 0) return project;
  const paths = project.paths.slice(), before = paths[index];
  paths[index] = edited;
  return PathLinks.sync({ ...project, paths }, edited.id, before, partPoints);
}

export { App, AppErrorBoundary, replaceEditedPath, agentProposalMatchesPublishedContext, agentProposalPreviewResult, canApplyAgentProposalCandidate, currentPathLength, duplicatePathForLibrary, requestWaypointPreview, selectedAgentProposalPreview, stableRoutineOverlay, waypointPreviewResult };
