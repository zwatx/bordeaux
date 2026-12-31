import { rekeyRoutineNodes, routineChildLists as childLists, routineGroupChildError } from "../../core/routineChildren";
import { robotValueSchemasEqual } from "../../core/robotValueSchema";
import { commandArgumentsMismatch } from "./commandArguments";
import { robotParameterValueError, robotSchemaValueError } from "../../core/robotCommands";
import { PM } from "./pathMath";
import { UnitPrefs } from "./unitPreferences";
import { createRoutineNodeId } from "../../core/project/ids";
import { commandUseEstimate, loopRunsSpanS, routineCommandStepRunS, routineStepTimedByRunTime } from "../../core/commandLoads";
import { groupDriveUsage, groupHasDrive, isRoutineMotion, parallelDriveConflict, PARALLEL_DRIVE_ERRORS, pathsAfterRuntimeMotion } from "../../core/routineMotion";

// Autonomous Routine — autonomous routine model + run engine (no React).
// A routine is an ordered list of STEPS. Three step kinds: Path, Decision, Function.
// A Function carries a runtime capability or a generated Robot command.
// Autonomous Routine is robot-agnostic: it ORCHESTRATES runtime generation, it does not define behaviors.
  // ---- runtime capabilities a Function can carry ----
  const CATS = {
    command:   { id: 'command',   label: 'Command',   icon: 'bolt',     color: '#4fbf78', blurb: 'Run a robot command between paths' },
    terminate: { id: 'terminate', label: 'Terminate', icon: 'stop',    color: '#d2655f', blurb: 'End the running path early and advance' },
    sequence:  { id: 'sequence',  label: 'Sequence',  icon: 'shuffle',  color: '#8a7bf0', blurb: 'Skip, repeat, jump, reorder paths' },
    generate:  { id: 'generate',  label: 'Generate',  icon: 'compass',  color: '#cf962f', blurb: 'Invoke a runtime path function' },
    velocity:  { id: 'velocity',  label: 'Velocity',  icon: 'gauge',    color: '#2bb3c4', blurb: 'Scale drive velocities live' },
  };
  const AUTHORABLE_STEPS = [
    { id: 'path', type: 'path', label: 'Path', description: 'Follow a planned trajectory', icon: 'route', color: 'var(--accent)' },
    { id: 'command', type: 'function', cat: 'command', label: 'Command', description: 'Run a generated robot command between paths', icon: 'bolt', color: '#4fbf78' },
    { id: 'driveCommand', type: 'driveCommand', label: 'Drive with command', icon: 'handoff' },
    { id: 'generateAndFollow', type: 'generateAndFollow', label: 'Generate and follow', icon: 'route' },
    { id: 'repeat', type: 'repeat', label: 'Repeat', icon: 'repeat' },
    { id: 'group', type: 'group', label: 'Group', icon: 'parallel' },
    { id: 'end', type: 'end', cat: 'routine', label: 'End routine', icon: 'stop' },
    { id: 'wait', type: 'builtin', cat: 'wait', label: 'Wait', description: 'Pause the routine before its next step', icon: 'pause', color: '#cf962f' },
  ];

  function branches(node) {
    if (node.type === 'decision') return [
      { id: 'then', label: node.thenLabel || 'True', nodes: node.then || [], operator: 'eq', value: true },
      { id: 'else', label: node.elseLabel || 'False', nodes: node.else || [], operator: 'eq', value: false },
    ];
    if (node.type === "repeat") return [{ id: "body", label: "Repeat", nodes: node.nodes || [] }];
    if (node.type === "group") return [{ id: "body", label: groupLabel(node.mode), nodes: node.nodes || [] }];
    if (node.type === "generatedTrajectory" && node.fallback?.type === "branch") return [{ id: "fallback", label: "Fallback", nodes: node.fallback.nodes || [], readOnly: true }];
    return node.outputBranch?.routes || [];
  }

  const groupLabel = (mode) => mode === 'sequential' ? 'Sequential group' : 'Parallel group';

  /** A routine command's loop in words: "for 5.00 s" or "until Ready = true". */
  function loopSummary(loop, command) {
    const until = loop?.until;
    if (!until) return '';
    if (until.kind === 'time') return 'for ' + (Number.isFinite(until.seconds) ? until.seconds.toFixed(2) + ' s' : '(choose a time)');
    if (until.kind === 'output') {
      const output = branchOutputs(command).find((item) => item.name === until.output);
      if (!until.output) return 'until a result (choose one)';
      const name = output?.label || until.output;
      return until.value === undefined ? 'until ' + name + ' (choose a value)' : 'until ' + name + ' ' + routeSummary({ operator: until.operator, value: until.value });
    }
    return 'until a path limit';
  }

  /**
   * A command step's preview time on `robot`, `{ durS, timing, runTimeS }`. The use's power estimate may say how long it
   * runs (Runs for), its own or the one `robot` inherits. With one, the step is an estimate: one run, or for a time
   * loop the whole runs that start before its limit, counted as command load windows count them (loopRunsSpanS). A
   * time limit still wins: when the estimate reaches it or the run time is unknown, the step uses the upper bound.
   * Without a usable estimate or time limit the step is untimed. Estimates are preview only.
   */
  function commandTiming(node, robot) {
    const until = node?.invocation?.loop?.until;
    const limitS = Number.isFinite(node?.ends?.timeoutS) ? node.ends.timeoutS : undefined;
    if (node?.ends?.endWhen) return limitS === undefined ? { durS: 0, timing: 'unknown' } : { durS: limitS, timing: 'upperBound' };
    const loopS = until?.kind === 'time' && Number.isFinite(until.seconds) && until.seconds > 0 ? until.seconds : undefined;
    const saved = node?.invocation?.commandId && robot ? commandUseEstimate(node.invocation, robot)?.runTimeS : undefined;
    const runTimeS = Number.isFinite(saved) && saved > 0 ? saved : undefined;
    const estimateS = runTimeS === undefined ? undefined : !until ? runTimeS : loopS !== undefined ? loopRunsSpanS(loopS, runTimeS) : undefined;
    if (limitS !== undefined && (estimateS === undefined || limitS <= estimateS)) {
      return estimateS === undefined ? { durS: limitS, timing: 'upperBound' } : { durS: limitS, timing: 'upperBound', runTimeS };
    }
    if (estimateS !== undefined) return { durS: estimateS, timing: 'estimate', runTimeS };
    return { durS: 0, timing: 'unknown' };
  }

  // How little a time is known, for the timing of a whole group or routine.
  const TIMING_RANK = { exact: 0, instant: 0, upperBound: 1, estimate: 2, unknown: 3 };
  /** How well a group's preview time is known: one untimed step leaves the whole group untimed, one estimate an estimate. */
  function groupTiming(node, robot) {
    if (groupHasDrive(node)) return 'unknown';
    let timing = 'exact';
    walk(node?.nodes, (child) => {
      const next = child.type === 'builtin' && child.ends?.endWhen ? 'upperBound'
        : child.type === 'function' ? commandTiming(child, robot).timing : 'exact';
      if (TIMING_RANK[next] > TIMING_RANK[timing]) timing = next;
    });
    return timing;
  }

  /** The mark before a preview time: "≈ " for an estimate, "≤ " for an upper bound. */
  function timingPrefix(timing) { return timing === 'estimate' ? '≈ ' : timing === 'upperBound' ? '≤ ' : ''; }

  const countOf = (count, singular) => count + ' ' + singular + (count === 1 ? '' : 's');
  /** A trace's total time as the transport and the routine library show it: any estimate makes it "≈", else a limit "≤". */
  function previewTotalLabel(run) {
    const duration = run.duration || { maxS: run.total, unknownCount: 0, estimateCount: 0, usesLimits: false };
    const prefix = duration.estimateCount > 0 ? '≈ ' : duration.maxS !== null && duration.minS < duration.maxS ? '≤ ' : '';
    return prefix + UnitPrefs.format(run.total || 0, 's', 2);
  }
  /**
   * What a trace's total counts, as [sentence, short form] pairs; the short form fits a narrow transport. Untimed steps
   * add no preview time; that is not a claim that they take none.
   */
  function durationFacts(run) {
    const duration = run.duration || {};
    return [
      run.runtimeBoundary && ['Preview ends at ' + run.runtimeBoundary, 'Ends at ' + run.runtimeBoundary],
      duration.usesLimits && ['Using time limits', 'Time limits'],
      duration.estimateCount > 0 && [countOf(duration.estimateCount, 'step') + ' estimated from Runs for', duration.estimateCount + ' estimated'],
      !run.runtimeBoundary && duration.unknownCount > 0 && [countOf(duration.unknownCount, 'untimed step') + ' not counted', duration.unknownCount + ' untimed'],
    ].filter(Boolean);
  }
  /** What a trace's total counts, in short phrases (durationFacts' sentences). */
  function durationNotes(run) {
    return durationFacts(run).map(([sentence]) => sentence);
  }

  /** The loop a replacement command can keep: a time loop always; an output condition only on an equal output type. */
  function carryLoop(loop, command) {
    const until = loop?.until;
    if (!until) return undefined;
    if (until.kind === 'time') return { until: { ...until } };
    if (until.kind !== 'output' || !command) return undefined;
    const output = branchOutputs(command).find((item) => item.name === until.output);
    if (!output || !until.schema || !robotValueSchemasEqual(output.schema, until.schema)) return undefined;
    return until.value === undefined || !robotParameterValueError(until.value, { ...output, schema: until.schema }) ? { until: { ...until } } : undefined;
  }

  function selectedBranch(node, outcomes) {
    const routes = branches(node);
    return routes.find((route) => route.id === outcomes?.[node.id]) || routes[0];
  }

  function branchOutputs(command) {
    return (command?.outputs || []).filter((output) =>
      ['boolean', 'enum', 'number', 'integer', 'integerString', 'decimalString'].includes(output.schema?.kind)
      && (output.schema.kind !== 'enum' || output.schema.enumValues.length <= 255));
  }

  function newOutputBranch(output) {
    const route = (label, operator, value) => ({ id: createRoutineNodeId(), label, operator,
      ...(value !== undefined ? { value } : {}), nodes: [] });
    const kind = output.schema.kind;
    const routes = kind === 'boolean' ? [route('True', 'eq', true), route('False', 'eq', false)]
      : kind === 'enum' ? [...output.schema.enumValues.map((value) => route(value, 'eq', value)), route('Otherwise', 'otherwise')]
      : [route('Match', 'gte', kind.endsWith('String') ? '0' : 0), route('Otherwise', 'otherwise')];
    return { output: output.name, schema: output.schema, routes };
  }

  /**
   * The saved branch moved onto `output` with every route, name and nested step intact, or null. Only an output whose
   * value type is structurally equal and whose bounds admit every saved comparison value can take the routes as they are.
   */
  function carryBranch(branch, output) {
    if (!branch || !output || !robotValueSchemasEqual(output.schema, branch.schema)) return null;
    const fits = branch.routes.every((route) => route.operator === 'otherwise' || !robotParameterValueError(route.value, { ...output, schema: branch.schema }));
    return fits ? { ...branch, output: output.name, schema: output.schema } : null;
  }

  function routeSteps(routes) {
    return routes.reduce((count, route) => count + branchCount(route.nodes), 0);
  }

  /** Computes one explicit branch edit from live data; the caller owns history and input admission. */
  function branchEdit(branch, outputs, intent) {
    const refused = { status: 'refused', removed: 0 }, unchanged = { status: 'unchanged', removed: 0 };
    const applied = (next, removed = 0) => ({ status: 'applied', branch: next, removed });
    if (intent.kind === 'output') {
      if (intent.output === (branch?.output || '')) return unchanged;
      if (intent.output === '') return applied(undefined, routeSteps(branch.routes));
      const output = outputs.find((item) => item.name === intent.output);
      if (!output) return refused;
      // An output with the same value type keeps the routes and their steps; any other is a fresh set.
      const carried = carryBranch(branch, output);
      return carried ? applied(carried) : applied(newOutputBranch(output), routeSteps(branch?.routes || []));
    }
    if (intent.kind === 'rebuild') {
      const output = outputs.find((item) => item.name === branch?.output);
      return !branch || !output || robotValueSchemasEqual(output.schema, branch.schema)
        ? unchanged : applied(newOutputBranch(output), routeSteps(branch.routes));
    }
    if (!branch) return refused;
    const routes = branch.routes, index = routes.findIndex((route) => route.id === intent.routeId), route = routes[index];
    const numeric = ['number', 'integer', 'integerString', 'decimalString'].includes(branch.schema.kind);
    if (intent.kind === 'addComparison') {
      if (!numeric) return refused;
      if (routes.length >= 256) return unchanged;
      const added = newOutputBranch({ name: branch.output, schema: branch.schema }).routes[0];
      return applied({ ...branch, routes: [...routes.slice(0, -1), added, routes.at(-1)] });
    }
    if (!route) return refused;
    if (intent.kind === 'removeRoute') {
      return !numeric || route.operator === 'otherwise' || routes.length <= 2 ? refused
        : applied({ ...branch, routes: routes.filter((item) => item.id !== route.id) }, branchCount(route.nodes));
    }
    if (intent.kind === 'routeEarlier') {
      if (!numeric || route.operator === 'otherwise') return refused;
      if (!index) return unchanged;
      const next = routes.slice(); [next[index - 1], next[index]] = [next[index], next[index - 1]];
      return applied({ ...branch, routes: next });
    }
    if (intent.kind !== 'patchRoute') return refused;
    const patch = intent.patch || {}, allowed = {};
    if (Object.hasOwn(patch, 'label')) {
      if (typeof patch.label !== 'string') return refused;
      if (patch.label.trim()) allowed.label = patch.label.trim();
    }
    if (Object.hasOwn(patch, 'operator') || Object.hasOwn(patch, 'value')) {
      if (!numeric || route.operator === 'otherwise') return refused;
      if (Object.hasOwn(patch, 'operator')) {
        if (!['eq', 'neq', 'lt', 'lte', 'gt', 'gte'].includes(patch.operator)) return refused;
        allowed.operator = patch.operator;
      }
      if (Object.hasOwn(patch, 'value')) {
        const current = outputs.find((item) => item.name === branch.output);
        // A changed catalog output keeps the old routes until explicit rebuild; its bounds belong to its new schema.
        const output = current && robotValueSchemasEqual(current.schema, branch.schema) ? current : null;
        if (robotParameterValueError(patch.value, { ...output, name: branch.output, schema: branch.schema })
          || branch.schema.valueType === 'SGL' && !Number.isFinite(Math.fround(patch.value))) return refused;
        allowed.value = patch.value;
      }
    }
    if (Object.keys(allowed).every((key) => allowed[key] === route[key])) return unchanged;
    return applied({ ...branch, routes: routes.map((item) => item.id === route.id ? { ...item, ...allowed } : item) });
  }

  function routeSummary(route) {
    if (route.operator === 'otherwise') return 'Otherwise';
    const symbols = { eq: '=', neq: '≠', lt: '<', lte: '≤', gt: '>', gte: '≥' };
    return (symbols[route.operator] || '=') + ' ' + String(route.value);
  }

  function authoritativeConditions(catalog) {
    if (!catalog || catalog.authoritative !== true || !['1.1', '1.2', '1.3'].includes(catalog.generatedSchemaVersion)) return [];
    return (catalog.conditions || []).map((condition) => ({
      value: condition.id,
      label: condition.label,
      meta: condition.description || condition.id,
    }));
  }

  function conditionPickerItems(conditions, value, empty) {
    const registered = conditions || [];
    const out = [{ value: '', label: empty || 'Choose a registered condition', meta: 'No condition selected' }, ...registered];
    if (value && !registered.some((condition) => condition.value === value)) {
      out.splice(1, 0, { value, label: value, meta: 'Unavailable in the linked generated catalog; replace or remove it before export', badge: 'invalid' });
    }
    return out;
  }

  // Wait is an editor/runtime instruction, independent of team code and catalogs.
  function hasWaitBuiltIn() { return true; }
  function authorableSteps() { return AUTHORABLE_STEPS; }

  function trajectoryGenerator(catalog, generatorId) {
    return catalog && catalog.authoritative === true && catalog.generatedSchemaVersion === '1.3'
      && Array.isArray(catalog.trajectoryGenerators)
      ? catalog.trajectoryGenerators.find((generator) => generator && generator.id === generatorId)
      : null;
  }

  function nodeDeploymentState(node, catalog) {
    if (!node || typeof node !== 'object') return { deployable: false, legacy: false, label: 'Unknown step' };
    if (isRoutineMotion(node)) return { deployable: false, legacy: false, editable: true, dynamic: true, label: MOTION_LABELS[node.type] };
    if ((node.type === 'function' && node.cat === 'command' || node.type === 'builtin' && node.builtinId === 'bordeaux.wait') && node.ends !== undefined) return { deployable: false, legacy: false, editable: true, label: node.type === 'builtin' ? 'Wait' : 'Command' };
    if (node.type === 'repeat' || node.type === 'end') return { deployable: false, legacy: false, editable: true, label: node.type === 'repeat' ? 'Repeat' : 'End' };
    if (node.type === 'group') return { deployable: true, legacy: false, label: groupLabel(node.mode) };
    if (node.type === 'path' || node.type === 'decision') return { deployable: true, legacy: false };
    if (node.type === 'builtin' && node.builtinId === 'bordeaux.wait') return { deployable: true, legacy: false };
    if (node.type === 'generatedTrajectory') {
      const generator = trajectoryGenerator(catalog, node.generatorId);
      return { deployable: Boolean(generator), legacy: false, dynamic: true, label: generator ? generator.label : 'Runtime dynamic trajectory' };
    }
    if (node.type === 'function' && node.cat === 'command') return { deployable: true, legacy: false };
    if (node.type === 'function' && CATS[node.cat]) return { deployable: false, legacy: true, label: CATS[node.cat].label };
    return { deployable: false, legacy: false, label: 'Unknown step' };
  }

  const MOTION_LABELS = Object.fromEntries(AUTHORABLE_STEPS.filter(isRoutineMotion).map(step => [step.type, step.label]));

  // ---- Sequence is a CORE Autonomous Routine feature: orchestration ops, robot-independent ----
  const SEQ_OPS = [
    { id: 'skip',    label: 'Skip path',         verb: 'Skip',        blurb: 'Skip the next path in the routine' },
    { id: 'repeat',  label: 'Repeat path',       verb: 'Repeat',      blurb: 'Run a path again before continuing' },
    { id: 'jump',    label: 'Jump to path',      verb: 'Jump to',     blurb: 'Continue the routine from another path' },
    { id: 'reorder', label: 'Reorder remaining', verb: 'Reorder',     blurb: 'Re-sequence the paths still ahead' },
    { id: 'insert',  label: 'Insert path',       verb: 'Insert',      blurb: 'Splice a path into the live sequence' },
    { id: 'remove',  label: 'Remove path',       verb: 'Remove',      blurb: 'Drop an upcoming path from the sequence' },
  ];
  const seqOp = (id) => SEQ_OPS.find((o) => o.id === id) || SEQ_OPS[0];

  const indexById = (items) => items instanceof Map ? items : new Map((items || []).map((item) => [item.id, item]));

  // ---- display title for any node ----
  function nodeTitle(node, paths, catalog, commands) {
    if (!node || typeof node !== 'object') return 'Unknown step';
    if (node.type === 'repeat') return node.times === undefined ? 'Repeat until command result' : `Repeat ${node.times} times`;
    if (node.type === 'end') return node.scope === 'repeat' ? 'Exit repeat' : 'End routine';
    if (node.type === 'group') return (typeof node.title === 'string' && node.title.trim()) || groupLabel(node.mode);
    if (node.type === 'path') { const p = paths instanceof Map ? paths.get(node.ref) : paths?.find((path) => path.id === node.ref); return p ? p.name : node.ref ? 'Unavailable path' : 'Choose a path'; }
    if (isRoutineMotion(node)) return (commands ? commands.get(node.invocation?.commandId) : catalog?.commands?.find(command => command.id === node.invocation?.commandId))?.label
      || node.title || node.invocation?.commandId || MOTION_LABELS[node.type];
    if (node.type === 'decision') return node.cond || 'Choose condition';
    if (node.type === 'builtin') return node.builtinId === 'bordeaux.wait' ? 'Wait' : 'Unsupported built-in';
    if (node.type === 'generatedTrajectory') {
      const generator = trajectoryGenerator(catalog, node.generatorId);
      return `${generator ? generator.label : (node.generatorId || 'Generated trajectory')}, Runtime dynamic`;
    }
    if (node.cat === 'command') return (typeof node.title === 'string' && node.title.trim()) || (node.invocation && node.invocation.commandId) || 'Choose command';
    if (node.cat === 'generate') return node.funcRef || 'GeneratePath';
    if (node.cat === 'sequence') { const o = seqOp(node.op); return o.verb + (node.target ? ', ' + node.target : ''); }
    return node.title || (CATS[node.cat] && CATS[node.cat].label) || 'Unknown step';
  }

  // ---- command step names ----
  // A command step's title is its name in the flow. Binding gives it a default (the command's label, or "Robot command"
  // for a placeholder); a team can name it instead, which is how placeholders are told apart before the code exists.
  // Change command replaces only a default title, so a team's name survives binding. Titles never reach the robot.
  const PLACEHOLDER_COMMAND_TITLE = 'Robot command';
  /** The title binding `command` (or none) gives a command step. */
  function commandDefaultTitle(command) { return (command && command.label) || PLACEHOLDER_COMMAND_TITLE; }
  /** A command step's own name, or '' when its title is only the default of its current binding. */
  function commandOwnName(node) {
    return node?.titleIsCustom === true && typeof node.title === 'string' ? node.title.trim() : '';
  }

  // ---- node factory ----
  function newNode(type, cat, pathRef) {
    const id = createRoutineNodeId();
    if (type === 'driveCommand') return { id, type, timeoutS: 2 };
    if (type === 'generateAndFollow') return { id, type, timeoutS: 0.25, pathResult: 'Trajectory' };
    if (type === 'repeat') return { id, type: 'repeat', times: 2, nodes: [] };
    if (type === 'group') return { id, type: 'group', mode: cat === 'sequential' ? 'sequential' : 'parallel', nodes: [] };
    if (type === 'end') return { id, type: 'end', scope: cat === 'repeat' ? 'repeat' : 'routine' };
    if (type === 'path') return { id, type: 'path', ref: pathRef || '' };
    if (type === 'decision') return { id, type: 'decision', cond: '', thenLabel: 'Yes', elseLabel: 'No', then: [], else: [] };
    if (type === 'builtin' && cat === 'wait') return { id, type: 'builtin', builtinId: 'bordeaux.wait', arguments: { durationS: 1 } };
    const c = cat || 'terminate';
    if (c === 'command') return { id, type: 'function', cat: 'command', title: PLACEHOLDER_COMMAND_TITLE, invocation: null };
    if (c === 'generate') return { id, type: 'function', cat: 'generate', funcRef: 'GeneratePath', trigger: 'On entry', params: [], note: '', preview: null };
    if (c === 'sequence') return { id, type: 'function', cat: 'sequence', op: 'skip', target: '', trigger: 'When condition is true', note: '' };
    if (c === 'velocity') return { id, type: 'function', cat: 'velocity', title: 'Velocity rule', trigger: 'When condition is true', scale: 0.5, note: '' };
    return { id, type: 'function', cat: 'terminate', title: 'Terminate', trigger: 'When condition is true', note: '' };
  }

  /**
   * A copy of `node` and every step inside it with fresh step IDs, for Duplicate. Stop rules and endings inside the copy
   * that read a step in it (`nodeId`) follow to that step's copy; references to steps outside stay as they are.
   */
  function duplicateNode(node) {
    const copy = _clone(node);
    rekeyRoutineNodes([copy]);
    return copy;
  }

  // ---- walk every node (incl. branch children) ----
  function walk(nodes, fn, depth = 0, branch = null) {
    const stack = [{ nodes: Array.isArray(nodes) ? nodes : [], index: 0, depth, branch }]; let count = 0;
    while (stack.length && count < 100000) {
      const frame = stack.at(-1);
      if (frame.depth > 64 || frame.index >= frame.nodes.length) { stack.pop(); continue; }
      const node = frame.nodes[frame.index++]; if (!node || typeof node !== 'object') continue;
      count++; fn(node, frame.depth, frame.branch);
      const lists = childLists(node);
      for (let index = lists.length - 1; index >= 0; index--) stack.push({ nodes: lists[index].nodes || [], index: 0, depth: frame.depth + 1, branch: lists[index].ref.route || lists[index].ref.routeId || lists[index].ref.kind });
    }
  }
  function findNode(routine, id) { let hit = null; walk(routine?.nodes, (n) => { if (n.id === id) hit = n; }); return hit; }
  function authoredPathJump(routine, issue) {
    const from = findNode(routine, issue.fromNodeId), to = findNode(routine, issue.nodeId);
    return from?.type === 'path' && to?.type === 'path' && from.ref === issue.fromPathId && to.ref === issue.toPathId;
  }
  function countSteps(routine) { let n = 0; walk(routine.nodes, () => n++); return n; }
  /**
   * The flow's step numbers: every step in reading order from 1, nested steps included, so a number names one row.
   * The field's step numbers and the step inspector show the same number; repeated passes keep their step's number.
   */
  function stepNumbers(routine) { const numbers = new Map(); walk(routine?.nodes, (node) => numbers.set(node.id, numbers.size + 1)); return numbers; }

  // A saved Generate reference keeps the ID of the path it was copied from, so its plan is stored under its step.
  // Both kinds are prefixed because imported path IDs can hold any text.
  const planKey = (node) => node.type === 'path' ? 'path:' + node.ref : 'generate:' + node.id;
  // Every path document the routine can follow in any branch, once each, with the key of its plan.
  function planningPaths(routine, paths) {
    const referenced = new Map(), pathsById = indexById(paths);
    walk(routine.nodes, (node) => {
      if (node.type === 'path') {
        const path = pathsById.get(node.ref);
        if (path) referenced.set(planKey(node), path);
      } else if (node.type === 'function' && node.cat === 'generate' && node.preview) {
        referenced.set(planKey(node), node.preview);
      }
    });
    return [...referenced].map(([key, path]) => ({ key, path }));
  }

  // ---- derive a path-bearing node into a field trajectory ----
  function derivePathNode(node, pathsById, robot, plannerId, plannedPaths, derivedPaths, derivePath = PM.derivePath) {
    let doc = null;
    if (node.type === 'path') doc = pathsById.get(node.ref);
    else if (node.type === 'function' && node.cat === 'generate' && node.preview) doc = node.preview;
    if (!doc) return null;
    if (derivedPaths.has(doc)) return derivedPaths.get(doc);
    const planned = plannedPaths && plannedPaths[planKey(node)];
    if (plannedPaths && !planned) return null;
    const d = planned || derivePath(doc, robot, 56, plannerId);
    const trajectory = d.finalTrajectory || null;
    const result = {
      doc,
      deriv: d,
      trajectory,
      pts: trajectory ? trajectory.samples : (d.sample?.pts || []),
      total: trajectory ? trajectory.totalTimeS : d.prof?.totalTime || 0,
    };
    derivedPaths.set(doc, result);
    return result;
  }

  function trajectoryPoseAt(trajectory, time) {
    const samples = trajectory && trajectory.samples;
    if (!samples || !samples.length) return null;
    if (samples.length === 1 || time <= samples[0].t) {
      const sample = samples[0];
      return { x: sample.x, y: sample.y, heading: sample.headingRad, speed: sample.velocityMps, s: sample.s, f: sample.f };
    }
    if (time >= samples[samples.length - 1].t) {
      const sample = samples[samples.length - 1];
      return { x: sample.x, y: sample.y, heading: sample.headingRad, speed: sample.velocityMps, s: sample.s, f: sample.f };
    }
    let low = 1, high = samples.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (samples[middle].t < time) low = middle + 1;
      else high = middle;
    }
    const after = samples[low], before = samples[low - 1];
    const ratio = Math.max(0, Math.min(1, (time - before.t) / Math.max(1e-9, after.t - before.t)));
    const headingDelta = Math.atan2(
      Math.sin(after.headingRad - before.headingRad),
      Math.cos(after.headingRad - before.headingRad),
    );
    const lerp = (first, second) => first + (second - first) * ratio;
    return {
      x: lerp(before.x, after.x),
      y: lerp(before.y, after.y),
      heading: before.headingRad + headingDelta * ratio,
      speed: lerp(before.velocityMps, after.velocityMps),
      s: lerp(before.s, after.s),
      f: lerp(before.f, after.f),
    };
  }

  // A display trace of local choices, never execution or predicate evaluation.
  function buildRun(routine, paths, robot, outcomes, plannerId, catalog, plannedPaths, viewOptions = {}) {
    const derivePath = typeof catalog === 'function' ? catalog : PM.derivePath;
    if (typeof catalog === 'function') catalog = null;
    const issues = [], assumptions = ['Routes are chosen locally and apply to every occurrence.', 'Commands are assumed to complete naturally; conditions and outputs are not evaluated.', 'Poses are planned references; command motion is unknown.'];
    // minS counts exact time only; estimateCount steps were timed from their estimates' Runs for.
    const result = { steps: [], segs: [], total: 0, duration: { minS: 0, maxS: 0, unknownCount: 0, estimateCount: 0, usesLimits: false },
      truncated: false, stopReason: 'complete', assumptions, issues, timedPlayable: false, workCount: 0 };
    const invalid = message => { result.blocked = true; result.stopReason = 'invalid'; result.planningError = message; issues.push({ code: 'preview-invalid', severity: 'error', message }); };
    if (plannedPaths?.status && plannedPaths.status !== 'ready') {
      invalid(plannedPaths.error || 'Paths are not ready.'); result.planningStatus = plannedPaths.status; return result;
    }
    // Independent authored-tree budget prevents malformed deep/cyclic input from
    // reaching recursive helpers or a planner before the display budget applies.
    const tree = [{ nodes: routine?.nodes, depth: 0 }], ids = new Set(), authoredPaths = []; let authored = 0;
    const pathsById = indexById(paths);
    while (tree.length) {
      const frame = tree.pop();
      if (!Array.isArray(frame.nodes) || frame.depth > 64) { invalid('Routine child shape or depth is invalid.'); return result; }
      for (const node of frame.nodes) {
        if (++authored > 100000 || !node || typeof node !== 'object' || typeof node.id !== 'string' || ids.has(node.id)) { invalid('Routine node budget or identity is invalid.'); return result; }
        ids.add(node.id);
        if ((!isRoutineMotion(node) && !['path', 'decision', 'builtin', 'function', 'generatedTrajectory', 'repeat', 'end', 'group'].includes(node.type))
          || (node.type === 'end' && node.scope !== 'routine' && node.scope !== 'repeat')
          || ((node.type === 'repeat' || node.type === 'group') && !Array.isArray(node.nodes))
          || (node.type === 'group' && node.nodes.some((child) => routineGroupChildError(child)))
          || (node.type === 'decision' && (!Array.isArray(node.then) || !Array.isArray(node.else)))
          || (node.outputBranch && !Array.isArray(node.outputBranch.routes))) { invalid('Routine child shape or type is invalid.'); return result; }
        if (node.type === 'path' && !pathsById.has(node.ref)) { invalid(`Referenced path ${node.ref || '(unselected)'} is unavailable.`); return result; }
        if (node.type === 'path') authoredPaths.push(node);
        if (node.type === 'repeat' && (node.times === undefined ? node.until?.source !== 'output' : !Number.isInteger(node.times) || node.times < 1 || node.times > 50)) { invalid('Repeat needs a count from 1 to 50 or a command output stop rule.'); return result; }
        for (const list of childLists(node)) tree.push({ nodes: list.nodes, depth: frame.depth + 1 });
      }
    }
    const plannedValues = plannedPaths?.values || plannedPaths;
    const derivedPaths = new Map(), flat = [];
    const frames = [{ kind: 'list', nodes: routine.nodes, index: 0, depth: 0, passStack: [] }];
    let emitted = 0;
    const emit = (node, kind, passStack, extra = {}) => {
      if (emitted >= 2000) { result.truncated = true; result.stopReason = 'limit'; return false; }
      emitted++;
      flat.push({ node, nodeId: node.id, kind, occurrenceId: `occurrence-${emitted}`, passStack: passStack.map(pass => ({ ...pass })), ...extra });
      return true;
    };
    // A group's bounds in the trace; they time its children and are not steps themselves.
    const groupMark = (node, kind, passStack) => flat.push({ node, nodeId: node.id, kind, occurrenceId: `${node.id}:${kind}:${flat.length}`, passStack: passStack.map(pass => ({ ...pass })) });
    while (frames.length) {
      const frame = frames.at(-1);
      // Finishing a list consumes no expansion work and allows exactly-bound
      // naturally completed traces to remain complete.
      if (frame.kind === 'list' && frame.index >= frame.nodes.length) { frames.pop(); continue; }
      if (frame.kind === 'repeat' && frame.pass >= frame.passes) { frames.pop(); continue; }
      if (frame.kind === 'groupEnd') { groupMark(frame.node, 'groupEnd', frame.passStack); frames.pop(); continue; }
      if (++result.workCount > 8000) { result.truncated = true; result.stopReason = 'limit'; break; }
      if (frame.depth > 64) { invalid('Routine nesting exceeds 64 levels.'); break; }
      if (frame.kind === 'repeat') {
        frame.pass++;
        const passStack = [...frame.passStack, { repeatId: frame.node.id, pass: frame.pass }];
        if (!emit(frame.node, 'repeat', passStack, { pass: frame.pass, passes: frame.passes })) break;
        frames.push({ kind: 'list', nodes: frame.node.nodes, index: 0, depth: frame.depth + 1, passStack });
        continue;
      }
      const node = frame.nodes[frame.index++], passStack = frame.passStack;
      // A parallel sibling may begin motion at the group's start. Stop before the entire group.
      if (isRoutineMotion(node) || (node.type === 'group' && node.mode === 'parallel' && groupHasDrive(node))) {
        if (emit(node, 'runtime', passStack, { label: nodeTitle(node, paths, catalog) })) {
          result.stopReason = 'runtime';
          result.runtimeBoundary = flat.at(-1).label;
          for (const pending of frames.slice().reverse()) {
            if (pending.kind === 'groupEnd') groupMark(pending.node, 'groupEnd', pending.passStack);
          }
        }
        break;
      }
      if (node.type === 'group') {
        groupMark(node, 'groupStart', passStack);
        frames.push({ kind: 'groupEnd', node, depth: frame.depth, passStack });
        frames.push({ kind: 'list', nodes: node.nodes, index: 0, depth: frame.depth + 1, passStack });
        continue;
      }
      if (node.type === 'repeat') {
        const requested = viewOptions.repeatPasses?.[node.id];
        const passes = node.until ? Math.max(1, Math.min(node.times ?? 50, Number.isInteger(requested) ? requested : 1)) : node.times;
        if (node.until && (node.times === undefined || passes < node.times)) assumptions.push(`Repeat ${node.id}: assume its stop check is true after pass ${passes}.`);
        frames.push({ kind: 'repeat', node, pass: 0, passes, depth: frame.depth, passStack }); continue;
      }
      const kind = node.type === 'decision' ? 'decision' : node.type === 'path' ? 'path' : node.type === 'builtin' ? 'wait'
        : node.type === 'end' ? 'end' : node.type === 'generatedTrajectory' ? 'dynamic' : node.cat === 'generate' && node.preview ? 'gen' : 'event';
      if (!emit(node, kind, passStack)) break;
      if (node.type === 'end') {
        if (node.scope === 'routine') { result.stopReason = 'endStep'; frames.length = 0; break; }
        const repeatIndex = frames.findLastIndex(item => item.kind === 'repeat');
        if (repeatIndex < 0) { invalid('Exit repeat has no enclosing repeat.'); break; }
        frames.splice(repeatIndex); continue;
      }
      if (node.type === 'decision') {
        const selected = outcomes?.[node.id] === 'else' ? node.else : node.then;
        frames.push({ kind: 'list', nodes: selected || [], index: 0, depth: frame.depth + 1, passStack });
      } else if (node.outputBranch) {
        const route = selectedBranch(node, outcomes);
        if (route) frames.push({ kind: 'list', nodes: route.nodes || [], index: 0, depth: frame.depth + 1, passStack });
      }
    }
    const numbers = stepNumbers(routine);
    let lastPose = null, previousPath = null, previousDoc = null;
    const continuityEdges = new Set(), clock = routineClock((node) => groupTiming(node, robot));
    // The trace in emission order, group bounds included, so routinePowerRun can retime it.
    result.trace = flat;
    result.groupSpans = clock.spans;
    for (const it of flat) {
      if (it.kind === 'groupStart') { clock.openGroup(it); continue; }
      if (it.kind === 'groupEnd') { clock.closeGroup(); continue; }
      const t = clock.startStep();
      let dur = 0, timing = 'instant', extras = { pose: lastPose ? { ...lastPose, speed: 0 } : null };
      if (it.kind === 'runtime') {
        timing = 'unknown';
        extras = { pose: null };
      } else if (it.kind === 'path' || it.kind === 'gen') {
        const dp = derivePathNode(it.node, pathsById, robot, plannerId, plannedValues, derivedPaths, derivePath);
        if (!dp || !Array.isArray(dp.pts) || dp.pts.length < 2 || !Number.isFinite(dp.total) || dp.total < 0) { invalid(`Path ${it.node.ref || it.node.id} has no usable authoritative plan.`); break; }
        dur = dp.total; timing = 'exact';
        const step = numbers.get(it.node.id), label = it.node.type === 'path' ? dp.doc.name : ('Saved reference: ' + dp.doc.name);
        const startPose = dp.trajectory ? trajectoryPoseAt(dp.trajectory, 0) : PM.poseAtTime(0, dp.pts, dp.deriv.prof, dp.deriv.anchors, dp.deriv.mode, dp.deriv.rev);
        if (lastPose && startPose) {
          const distanceM = Math.hypot(lastPose.x - startPose.x, lastPose.y - startPose.y);
          const headingRad = Math.abs(Math.atan2(Math.sin(lastPose.heading - startPose.heading), Math.cos(lastPose.heading - startPose.heading)));
          const edge = JSON.stringify([previousPath, it.node.id]);
          if ((distanceM > .001 || headingRad > .001) && !continuityEdges.has(edge)) {
            // The jump names both paths and poses the trace used, so the field can draw it and the inspector can link
            // this path's start to that previous path's end.
            continuityEdges.add(edge); issues.push({ nodeId: it.node.id, occurrenceId: it.occurrenceId, code: 'reference-discontinuity', severity: 'warning',
              message: 'The next planned path starts at a different reference pose.', distanceM, headingRad, size: jumpSize(distanceM, robot),
              fromNodeId: previousPath, fromPathId: previousDoc.id, toPathId: dp.doc.id,
              from: { x: lastPose.x, y: lastPose.y, heading: lastPose.heading }, to: { x: startPose.x, y: startPose.y, heading: startPose.heading } });
          }
        }
        result.segs.push({ nodeId: it.node.id, occurrenceId: it.occurrenceId, passStack: it.passStack, timing, kind: it.kind, label, step,
          pts: dp.pts, t0: t, t1: t + dur, deriv: dp.deriv, trajectory: dp.trajectory, doc: dp.doc });
        extras = { segIdx: result.segs.length - 1, step, label, dist: dp.trajectory ? dp.trajectory.totalDistanceM : dp.deriv.sample.length };
        // The robot starts where its first path does, so steps before that path show it waiting there.
        if (!previousPath && startPose && !result.steps.some((earlier) => earlier.kind === 'runtime')) {
          for (const waiting of result.steps) if (waiting.segIdx == null) waiting.pose = { ...startPose, speed: 0 };
        }
        lastPose = dp.trajectory ? trajectoryPoseAt(dp.trajectory, dp.total) : PM.poseAtTime(dp.total, dp.pts, dp.deriv.prof, dp.deriv.anchors, dp.deriv.mode, dp.deriv.rev);
        previousPath = it.node.id; previousDoc = dp.doc;
      } else if (it.kind === 'wait') {
        dur = Math.max(0, Number.isFinite(it.node.arguments?.durationS) ? it.node.arguments.durationS : 0);
        timing = it.node.ends?.endWhen ? 'upperBound' : 'exact';
      } else if (it.kind === 'event' || it.kind === 'dynamic') {
        // Run time estimates, limits and untimed commands follow commandTiming; untimed time is not claimed by totals.
        ({ durS: dur, timing } = commandTiming(it.node, robot));
        if (it.kind === 'dynamic') extras.dynamic = true;
      }
      if (timing === 'unknown') result.duration.unknownCount++;
      if (timing === 'estimate') result.duration.estimateCount++;
      if (timing === 'upperBound') result.duration.usesLimits = true;
      result.steps.push({ ...it, t0: t, t1: t + dur, dur, timing, ...extras });
      clock.endStep(dur, timing === 'exact');
    }
    // A truncated trace can stop inside a group.
    const t = clock.finish();
    result.duration.minS = clock.exactS;
    result.duration.maxS = result.duration.unknownCount || result.duration.estimateCount ? null : t;
    if (clock.parallel) result.steps = byEndTime(result.steps);
    result.total = t; result.timedPlayable = !result.blocked && t > 0;
    if (result.runtimeBoundary) {
      const previewed = new Set(result.segs.map(seg => seg.nodeId));
      result.referencePaths = new Map();
      for (const node of authoredPaths) {
        if (previewed.has(node.id)) continue;
        const path = derivePathNode(node, pathsById, robot, plannerId, plannedValues, derivedPaths, derivePath);
        if (!path?.pts?.length || !Number.isFinite(path.total)) continue;
        result.referencePaths.set(node.id, { nodeId: node.id, kind: 'path', step: numbers.get(node.id), label: path.doc.name, pts: path.pts,
          t0: 0, t1: path.total, deriv: path.deriv, doc: path.doc });
      }
    }
    return result;
  }

  // Parallel children overlap; keep steps ordered by end time so time lookup stays a binary search.
  function byEndTime(steps) {
    return steps.map((step, index) => [step, index]).sort((a, b) => a[0].t1 - b[0].t1 || a[1] - b[1]).map(([step]) => step);
  }

  /**
   * The routine clock over a trace: steps run one after another, each child of a parallel group starts at the group's
   * start and the group ends with its latest child, and a sequential group runs its children in turn. `exactS` counts
   * only exactly timed steps, the same way. Group spans collect in `spans` as groups close,
   * with `timingOf(node)` as their timing when given.
   */
  function routineClock(timingOf) {
    let t = 0, exactS = 0, parallel = false;
    const groups = [], spans = [];
    const startChild = () => {
      const parent = groups.at(-1);
      if (parent?.mode === 'parallel') { t = parent.start; exactS = parent.exactStart; }
    };
    const endChild = () => {
      const parent = groups.at(-1);
      if (parent?.mode === 'parallel') { parent.end = Math.max(parent.end, t); parent.exactEnd = Math.max(parent.exactEnd, exactS); }
    };
    const closeGroup = () => {
      const group = groups.pop();
      if (!group) return;
      if (group.mode === 'parallel') { t = group.end; exactS = group.exactEnd; }
      endChild();
      spans.push({ nodeId: group.node.id, occurrenceId: group.occurrenceId, passStack: group.passStack, mode: group.mode, t0: group.start, t1: t,
        ...(timingOf ? { timing: timingOf(group.node) } : {}) });
    };
    return {
      spans,
      get exactS() { return exactS; },
      get parallel() { return parallel; },
      openGroup(it) {
        startChild();
        const mode = it.node.mode === 'sequential' ? 'sequential' : 'parallel';
        if (mode === 'parallel') parallel = true;
        groups.push({ node: it.node, occurrenceId: it.occurrenceId, passStack: it.passStack, mode, start: t, end: t, exactStart: exactS, exactEnd: exactS });
      },
      closeGroup,
      /** The time the next step starts. */
      startStep() { startChild(); return t; },
      endStep(dur, exact) { t += dur; if (exact) exactS += dur; endChild(); },
      /** Closes any group a truncated trace left open; the routine's end time. */
      finish() { while (groups.length) closeGroup(); return t; },
    };
  }

  /** The robot's smaller footprint extent in meters (its width for a rectangle). */
  function robotSpan(robot) {
    const vertices = robot?.footprint?.kind === 'polygon' && Array.isArray(robot.footprint.verticesM) ? robot.footprint.verticesM : null;
    if (!vertices?.length) return Math.min(robot?.l || 0.8, robot?.w || 0.8);
    const extent = (axis) => Math.max(...vertices.map((point) => point[axis])) - Math.min(...vertices.map((point) => point[axis]));
    return Math.min(extent('x'), extent('y'));
  }
  /**
   * How far a path starts from where the robot is, by the robot's own size. Small: within a tenth of the robot's
   * width, where both footprints nearly coincide and a path follower closes the gap as it starts (the path library
   * calls this "Starts here"). Large: a whole robot width or more, so the two footprints no longer touch and the robot
   * would cross ground the routine never plans. Medium: anything between.
   */
  function jumpSize(distanceM, robot) {
    const span = robotSpan(robot);
    return distanceM <= span * 0.1 ? 'small' : distanceM >= span ? 'large' : 'medium';
  }

  // ---- pose along the run at time ----
  function poseAt(run, time, robot) {
    if (!run.steps.length) return null;
    const cur = run.steps[stepIndexAt(run.steps, time, true)];
    if (cur.segIdx != null) {
      const seg = run.segs[cur.segIdx];
      return seg.trajectory
        ? trajectoryPoseAt(seg.trajectory, time - cur.t0)
        : PM.poseAtTime(time - cur.t0, seg.pts, seg.deriv.prof, seg.deriv.anchors, seg.deriv.mode, seg.deriv.rev);
    }
    if (cur.pose) return { x: cur.pose.x, y: cur.pose.y, heading: cur.pose.heading || 0, speed: 0 };
    return null;
  }

  // Steps are emitted in time order, including zero-duration decisions. Find
  // the first matching end so boundary ties retain the previous step's pose.
  function stepIndexAt(steps, time) {
    if (!steps.length) return -1;
    if (!Number.isFinite(time) || time < steps[0].t0) return steps.length - 1;
    if (time >= steps.at(-1).t1) return steps.length - 1;
    let low = 0, high = steps.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (steps[middle].t1 <= time) low = middle + 1;
      else high = middle;
    }
    return Math.min(low, steps.length - 1);
  }

  // ---- which step is current at a time (for highlighting) ----
  function stepAt(run, time) {
    return stepIndexAt(run.steps, time, false);
  }

  // ---- field overlay descriptor for FieldView ----
  function fieldOverlay(run, opts) {
    opts = opts || {};
    const { time, running, playing = running, selectedId, selectedOccurrenceId } = opts;
    const reference = !playing && run.referencePaths?.get(selectedId);
    if (reference) return [{ ...reference, state: 'focus' }];
    const selHasSeg = !running && selectedId != null && run.segs.some((s) => s.nodeId === selectedId);
    return run.segs.map((seg) => {
      let state;
      if (running && time != null) {
        state = time >= seg.t1 ? 'done' : (time >= seg.t0 ? 'active' : 'pending');
        if (seg.kind === 'gen' && state !== 'pending') state = 'generated';
      } else if (selHasSeg) {
        if (selectedOccurrenceId ? seg.occurrenceId === selectedOccurrenceId : seg.nodeId === selectedId) state = seg.kind === 'gen' ? 'genfocus' : 'focus';
        else state = 'dim';
      } else {
        state = seg.kind === 'gen' ? 'generated' : 'done';
      }
      return { nodeId: seg.nodeId, occurrenceId: seg.occurrenceId, passStack: seg.passStack, label: seg.label, step: seg.step, pts: seg.pts, kind: seg.kind, state };
    });
  }

export const AUTO = { childLists, locate, checkEdit, editRoutine, analyze, flowSummary, isResultConsumer, newCommandEnds, branches, groupLabel, commandTiming, groupTiming, timingPrefix, previewTotalLabel, durationFacts, durationNotes, loopSummary, carryLoop, groupChildError: routineGroupChildError, selectedBranch, branchOutputs, newOutputBranch, carryBranch, branchEdit, routeSteps, routeSummary, CATS, AUTHORABLE_STEPS, authoritativeConditions, conditionPickerItems, hasWaitBuiltIn, authorableSteps, nodeDeploymentState, nodeTitle, commandDefaultTitle, commandOwnName, newNode, duplicateNode, walk, findNode, authoredPathJump, countSteps, stepNumbers, branchCount, isRoutineMotion, groupHasDrive,
    planningPaths, buildRun, poseAt, stepAt, fieldOverlay, jumpSize,
    update, remove, insertAfter, prepend, appendBranch, append, move, siblingNodes, canReorderRelative, reorderRelative };

  // ---- immutable-ish routine edits (operate on a deep clone) ----
  function _clone(o) { return JSON.parse(JSON.stringify(o)); }
  function update(routine, id, patch) { const r = _clone(routine); walk(r.nodes, (n) => { if (n.id === id) Object.assign(n, patch); }); return r; }
  function remove(routine, id) {
    const r = _clone(routine);
    const rm = (arr) => { const i = arr.findIndex((n) => n.id === id); if (i >= 0) { arr.splice(i, 1); return true; } for (const n of arr) { if (branches(n).some((route) => rm(route.nodes))) return true; } return false; };
    rm(r.nodes); return r;
  }
  function insertAfter(routine, id, node) {
    const r = _clone(routine);
    const ins = (arr) => { const i = arr.findIndex((n) => n.id === id); if (i >= 0) { arr.splice(i + 1, 0, node); return true; } for (const n of arr) { if (branches(n).some((route) => ins(route.nodes))) return true; } return false; };
    if (!ins(r.nodes)) r.nodes.push(node); return r;
  }
  function prepend(routine, node) { const r = _clone(routine); r.nodes.unshift(node); return r; }
  function appendBranch(routine, decId, branch, node) { const r = _clone(routine); walk(r.nodes, (n) => { if (n.id === decId) { const route = branches(n).find((route) => route.id === branch); if (route) route.nodes.push(node); } }); return r; }
  function append(routine, node) { const r = _clone(routine); r.nodes.push(node); return r; }
  // move a node up/down within its own containing array
  function move(routine, id, dir) {
    const r = _clone(routine);
    const mv = (arr) => {
      const i = arr.findIndex((n) => n.id === id);
      if (i >= 0) { const j = i + dir; if (j < 0 || j >= arr.length) return true; const t = arr[i]; arr[i] = arr[j]; arr[j] = t; return true; }
      for (const n of arr) { if (branches(n).some((route) => mv(route.nodes))) return true; }
      return false;
    };
    mv(r.nodes); return r;
  }
  function siblingNodes(routine, id) {
    const find = (nodes) => {
      if (nodes.some((node) => node.id === id)) return nodes;
      for (const node of nodes) {
        for (const route of branches(node)) {
          const siblings = find(route.nodes);
          if (siblings) return siblings;
        }
      }
      return null;
    };
    return find(routine.nodes);
  }
  function canReorderRelative(routine, id, targetId, before) {
    const siblings = siblingNodes(routine, id);
    if (!siblings || id === targetId) return false;
    const source = siblings.findIndex((node) => node.id === id);
    const target = siblings.findIndex((node) => node.id === targetId);
    if (target < 0) return false;
    return before ? source !== target - 1 : source !== target + 1;
  }
  // Feedback and mutation share the same sibling-only, non-no-op rule.
  function reorderRelative(routine, id, targetId, before) {
    if (!canReorderRelative(routine, id, targetId, before)) return routine;
    const r = _clone(routine);
    const siblings = siblingNodes(r, id);
    const [node] = siblings.splice(siblings.findIndex((item) => item.id === id), 1);
    const target = siblings.findIndex((item) => item.id === targetId);
    siblings.splice(before ? target : target + 1, 0, node);
    return r;
  }
  // total step count inside a branch (recursive)
  function branchCount(nodes) { let c = 0; walk(nodes || [], () => c++); return c; }
  const sameRef = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  function locate(routine, id) {
    const stack = [{ nodes: routine?.nodes || [], listRef: { kind: 'root' }, parent: null, repeatIds: [], groupIds: [], depth: 0, readOnly: false }];
    let count = 0;
    while (stack.length && count < 100000) {
      const frame = stack.pop();
      if (frame.depth > 64 || !Array.isArray(frame.nodes)) continue;
      for (let index = 0; index < frame.nodes.length; index++) {
        const node = frame.nodes[index]; count++;
        if (node.id === id) return { node, siblings: frame.nodes, index, listRef: frame.listRef, parent: frame.parent, repeatIds: frame.repeatIds, groupIds: frame.groupIds, readOnly: frame.readOnly };
        for (const list of childLists(node)) stack.push({ nodes: list.nodes, listRef: list.ref, parent: node,
          repeatIds: node.type === 'repeat' ? [...frame.repeatIds, node.id] : frame.repeatIds,
          groupIds: node.type === 'group' ? [...frame.groupIds, node.id] : frame.groupIds, depth: frame.depth + 1, readOnly: frame.readOnly || Boolean(list.readOnly) });
      }
    }
    return null;
  }
  function resolveList(routine, ref) {
    if (!ref || ref.kind === 'fallback') return null;
    if (ref.kind === 'root') return routine.nodes;
    const owner = locate(routine, ref.nodeId);
    return owner && !owner.readOnly && childLists(owner.node).find(list => !list.readOnly && sameRef(list.ref, ref))?.nodes;
  }
  function routineLocations(routine) {
    const locations = new Map(), stack = [{ nodes: routine?.nodes || [], listRef: { kind: 'root' }, parent: null, repeatIds: [], depth: 0, readOnly: false }]; let count = 0;
    while (stack.length && count < 100000) {
      const frame = stack.pop(); if (frame.depth > 64 || !Array.isArray(frame.nodes)) continue;
      for (let index = 0; index < frame.nodes.length && count < 100000; index++) {
        const node = frame.nodes[index]; if (!node || typeof node !== 'object') continue; count++;
        locations.set(node.id, { node, siblings: frame.nodes, index, listRef: frame.listRef, parent: frame.parent, repeatIds: frame.repeatIds, readOnly: frame.readOnly });
        for (const list of childLists(node)) stack.push({ nodes: list.nodes, listRef: list.ref, parent: node, depth: frame.depth + 1,
          repeatIds: node.type === 'repeat' ? [...frame.repeatIds, node.id] : frame.repeatIds, readOnly: frame.readOnly || Boolean(list.readOnly) });
      }
    }
    return locations;
  }
  function scopedBindings(routine) {
    const exits = new Map(), outputs = new Map();
    for (const { node, repeatIds } of routineLocations(routine).values()) {
      if (node.type === 'end' && node.scope === 'repeat') exits.set(node.id, repeatIds.at(-1) || null);
      if (node.type === 'repeat' && node.until?.source === 'output') {
        const producer = node.nodes.find(n => n.id === node.until.nodeId && n.type === 'function' && n.cat === 'command');
        if (producer) outputs.set(node.id, producer.id);
      }
    }
    return { exits, outputs };
  }
  function editRoutine(routine, operation) {
    const fail = reason => ({ changed: false, routine, ...(reason ? { reason } : {}) });
    if (!routine || !Array.isArray(routine.nodes) || !operation) return fail('The routine is unavailable.');
    const before = scopedBindings(routine), result = _clone(routine);
    let focusId;
    if (operation.kind === 'insert' || operation.kind === 'move') {
      const list = resolveList(result, operation.listRef);
      if (!list) return fail('The destination no longer exists or is read-only.');
      if (!Number.isInteger(operation.index) || operation.index < 0 || operation.index > list.length) return fail('Choose a valid insertion position.');
      let index = operation.index, node;
      if (operation.kind === 'move') {
        const source = locate(result, operation.nodeId);
        if (!source || source.readOnly) return fail('The source no longer exists or is read-only.');
        let containsDestination = operation.listRef.nodeId === source.node.id;
        walk(childLists(source.node).flatMap(child => child.nodes), n => { if (n.id === operation.listRef.nodeId) containsDestination = true; });
        if (containsDestination) return fail('A step cannot move inside itself.');
        if (source.siblings === list && (index === source.index || index === source.index + 1)) return fail();
        node = source.siblings.splice(source.index, 1)[0];
        if (source.siblings === list && source.index < index) index--;
      } else {
        node = _clone(operation.node);
        if (!node || typeof node.id !== 'string') return fail('The new step is invalid.');
        const ids = new Set(), existingIds = new Set(routineLocations(routine).keys()); let duplicate = false;
        walk([node], n => { if (ids.has(n.id) || existingIds.has(n.id)) duplicate = true; ids.add(n.id); });
        if (duplicate) return fail('Step IDs must be unique.');
      }
      list.splice(index, 0, node); focusId = node.id;
    } else if (operation.kind === 'wrapRepeat') {
      const ids = operation.nodeIds;
      if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) return fail('Choose a unique contiguous range.');
      const locations = ids.map(id => locate(result, id));
      if (locations.some(item => !item || item.readOnly)) return fail('The selected steps no longer exist or are read-only.');
      const first = locations[0];
      if (locations.some((item, index) => item.siblings !== first.siblings || item.index !== first.index + index)) return fail('Choose contiguous sibling steps in run order.');
      const times = operation.times ?? 2;
      if (!Number.isInteger(times) || times < 1 || times > 50) return fail('Repeat count must be from 1 to 50.');
      const repeat = { id: operation.repeatId || createRoutineNodeId(), type: 'repeat', times, nodes: first.siblings.splice(first.index, ids.length) };
      if (locate(routine, repeat.id)) return fail('Step IDs must be unique.');
      first.siblings.splice(first.index, 0, repeat); focusId = repeat.id;
    } else if (operation.kind === 'wrapGroup') {
      const ids = operation.nodeIds;
      if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) return fail('Choose a unique contiguous range.');
      const locations = ids.map(id => locate(result, id));
      if (locations.some(item => !item || item.readOnly)) return fail('The selected steps no longer exist or are read-only.');
      const first = locations[0];
      if (locations.some((item, index) => item.siblings !== first.siblings || item.index !== first.index + index)) return fail('Choose contiguous sibling steps in run order.');
      if (operation.mode !== 'parallel' && operation.mode !== 'sequential') return fail('Choose parallel or sequential.');
      const blocked = locations.map(item => routineGroupChildError(item.node)).find(Boolean);
      if (blocked) return fail(blocked);
      const group = { id: operation.groupId || createRoutineNodeId(), type: 'group', mode: operation.mode, nodes: first.siblings.splice(first.index, ids.length) };
      if (locate(routine, group.id)) return fail('Step IDs must be unique.');
      first.siblings.splice(first.index, 0, group); focusId = group.id;
    } else if (operation.kind === 'unwrapGroup') {
      const source = locate(result, operation.nodeId);
      if (!source || source.node.type !== 'group' || source.readOnly) return fail('The group no longer exists or is read-only.');
      source.siblings.splice(source.index, 1, ...source.node.nodes); focusId = source.node.nodes[0]?.id;
    } else if (operation.kind === 'setGroupMode') {
      const source = locate(result, operation.nodeId);
      if (!source || source.node.type !== 'group' || source.readOnly) return fail('The group no longer exists or is read-only.');
      if (operation.mode !== 'parallel' && operation.mode !== 'sequential') return fail('Choose parallel or sequential.');
      if (source.node.mode === operation.mode) return fail();
      source.node.mode = operation.mode; focusId = source.node.id;
    } else if (operation.kind === 'unwrapRepeat') {
      const source = locate(result, operation.nodeId);
      if (!source || source.node.type !== 'repeat' || source.readOnly) return fail('The repeat no longer exists or is read-only.');
      if ([...before.exits.values()].includes(source.node.id)) return fail('Move or remove the exits before removing this repeat.');
      source.siblings.splice(source.index, 1, ...source.node.nodes); focusId = source.node.nodes[0]?.id;
    } else return fail('Unknown edit.');
    const pending = [{ nodes: result.nodes, depth: 0 }], retainedIds = new Set(); let count = 0;
    while (pending.length) {
      const frame = pending.pop();
      if (!Array.isArray(frame.nodes) || frame.depth > 64) return fail('This edit would exceed routine nesting limits.');
      for (const node of frame.nodes) {
        if (++count > 100000 || retainedIds.has(node.id)) return fail('This edit would exceed routine size or duplicate step IDs.');
        retainedIds.add(node.id);
        // Groups hold only commands that don't branch, waits and other groups; an edit never puts anything else inside one.
        if (node.type === 'group') {
          const blocked = node.nodes.map(child => routineGroupChildError(child)).find(Boolean);
          if (blocked) return fail(blocked);
          if (parallelDriveConflict(node) === 'owners') {
            // Older drafts can already contain this conflict. Keep edits available so the group can be repaired.
            const previous = locate(routine, node.id)?.node;
            if (previous?.type !== 'group' || previous.mode !== 'parallel'
              || groupDriveUsage(node).drives > groupDriveUsage(previous).drives) {
              return fail(PARALLEL_DRIVE_ERRORS.owners);
            }
          }
        }
        for (const list of childLists(node)) pending.push({ nodes: list.nodes, depth: frame.depth + 1 });
      }
    }
    const after = scopedBindings(result);
    for (const [id, target] of before.exits) {
      if (after.exits.has(id) && after.exits.get(id) !== target) return fail('This edit would change which repeat an Exit leaves.');
    }
    for (const [id, target] of after.exits) {
      if (!before.exits.has(id) && target === null) return fail('Exit repeat needs an enclosing repeat.');
    }
    for (const [repeatId, producerId] of before.outputs) {
      if (locate(result, repeatId) && after.outputs.get(repeatId) !== producerId) return fail('The stop-result command must remain directly inside its repeat.');
    }
    return { changed: true, routine: result, focusId };
  }
  function checkEdit(routine, operation) {
    const result = editRoutine(routine, operation);
    return { allowed: result.changed, ...(result.reason ? { reason: result.reason } : {}) };
  }
  function isResultConsumer(routine, nodeId) {
    const location = locate(routine, nodeId);
    return Boolean(location?.node.outputBranch || location?.node.invocation?.loop?.until?.kind === 'output' || (location?.parent?.type === 'repeat'
      && location.parent.until?.source === 'output' && location.parent.until.nodeId === nodeId));
  }
  function newCommandEnds(routine, nodeId) { return { timeoutS: 2, onTimeout: isResultConsumer(routine, nodeId) ? 'endRoutine' : 'continue' }; }

  // Normal, End routine, and Exit repeat are distinct terminal outcomes.
  // A repeat consumes only its own Exit; route terminals survive later siblings.
  function flowOutcomes(nodes, depth = 0, cache = new WeakMap()) {
    if (!Array.isArray(nodes) || depth > 64) return new Set();
    if (cache.has(nodes)) return cache.get(nodes);
    let outcomes = new Set(['normal']);
    for (const node of nodes) {
      if (!outcomes.has('normal')) break;
      let next;
      if (node.type === 'end') next = new Set([node.scope === 'repeat' ? 'exitRepeat' : 'endRoutine']);
      else if (node.type === 'decision' || node.outputBranch) {
        next = new Set();
        const routes = node.type === 'decision' ? [node.then, node.else] : node.outputBranch.routes.map(route => route.nodes);
        for (const route of routes) for (const value of flowOutcomes(route, depth + 1, cache)) next.add(value);
      } else if (node.type === 'repeat') {
        next = new Set();
        for (const value of flowOutcomes(node.nodes, depth + 1, cache)) next.add(value === 'exitRepeat' ? 'normal' : value);
      } else next = new Set(['normal']);
      outcomes.delete('normal'); for (const value of next) outcomes.add(value);
    }
    cache.set(nodes, outcomes); return outcomes;
  }
  /** Authored control-flow outcomes, independent of the chosen preview trace.
   * A repeat consumes its own Exit; callers inspecting its body can still
   * distinguish leaving the repeat from completing a pass and looping back.
   */
  function flowSummary(nodes, cache) {
    const outcomes = flowOutcomes(nodes, 0, cache);
    return {
      normal: outcomes.has('normal'),
      endRoutine: outcomes.has('endRoutine'),
      exitRepeat: outcomes.has('exitRepeat'),
    };
  }
  function fallsThrough(nodes, cache) { return flowOutcomes(nodes, 0, cache).has('normal'); }
  function analyze(routine, paths = [], catalog = null, commands = indexById(catalog?.commands)) {
    const pathsById = indexById(paths);
    const locations = routineLocations(routine), flowCache = new WeakMap();
    const issues = [], conditions = new Set(authoritativeConditions(catalog).map(c => c.value));
    const add = (node, code, message, severity = 'error', details = {}) => issues.push({ nodeId: node.id, code, severity, message, ...details });
    const startChecks = pathsAfterRuntimeMotion(routine);
    // Without a catalog nothing could be checked, so a saved reference is only described as kept.
    const unavailable = what => 'The saved ' + what + (catalog ? ' is unavailable in the linked catalog.' : ' is kept; no robot code is loaded.');
    const predicate = (node, value) => {
      if (!value?.conditionId) add(node, 'condition-missing', 'Choose a registered condition.');
      else if (!conditions.has(value.conditionId)) add(node, 'condition-unavailable', unavailable('condition'));
    };
    walk(routine?.nodes, node => {
      if (node.type === 'path' && !pathsById.has(node.ref)) add(node, 'path-missing', 'The referenced path is unavailable.');
      if (startChecks.has(node.id) && !node.startPoseCheck) add(node, 'start-pose-check', 'Add a start-pose check before following this path after runtime motion.');
      if (isRoutineMotion(node)) {
        if (node.type === 'generateAndFollow' && !node.pathResult?.trim()) add(node, 'path-result-missing', 'Enter the path result name.');
        if (!node.invocation?.commandId) add(node, 'command-missing', 'Choose a robot command.');
        else {
          const command = commands.get(node.invocation.commandId);
          if (!command) add(node, 'command-unavailable', unavailable('command'));
          else if (commandArgumentsMismatch(node.invocation, command)) add(node, 'command-arguments', 'Saved arguments no longer match this command.');
        }
        return;
      }
      if (node.type === 'decision') predicate(node, { conditionId: node.cond });
      if (node.type === 'end' && node.scope === 'repeat' && !locations.get(node.id)?.repeatIds.length) add(node, 'exit-orphan', 'Exit repeat needs an enclosing repeat.');
      if (node.ends?.endWhen) predicate(node, node.ends.endWhen);
      if (node.ends?.timeoutS !== undefined && !node.ends.onTimeout) add(node, 'timeout-policy-missing', 'Choose what happens at the time limit.');
      if (node.type === 'function' && node.cat === 'command') {
        if (!node.invocation?.commandId) add(node, 'command-missing', 'Choose a robot command.');
        const command = commands.get(node.invocation?.commandId);
        if (node.invocation?.commandId && !command) add(node, 'command-unavailable', unavailable('command'));
        if (commandArgumentsMismatch(node.invocation, command)) add(node, 'command-arguments', 'Saved arguments no longer match this command.');
        const location = locations.get(node.id);
        const consumer = node.outputBranch || (location?.parent?.type === 'repeat' && location.parent.until?.source === 'output' && location.parent.until.nodeId === node.id);
        if (consumer && (node.ends?.endWhen || (node.ends?.timeoutS !== undefined && node.ends.onTimeout !== 'endRoutine'))) add(node, 'result-needs-completion', 'A result needs the command to finish.');
        if (node.outputBranch) {
          const output = branchOutputs(command).find(output => output.name === node.outputBranch.output);
          if (!output) add(node, 'output-unavailable', 'The saved command output is unavailable.');
          else if (!robotValueSchemasEqual(output.schema, node.outputBranch.schema)) add(node, 'output-schema-changed', 'The command output type changed; choose or repair its routes.');
        }
        const until = node.invocation?.loop?.until;
        if (until) {
          if (node.outputBranch) add(node, 'loop-branch', 'A looping command cannot branch on its output.');
          if (until.kind === 'distance' || until.kind === 'pathEnd') add(node, 'loop-path-only', 'Distance and path end loops apply only to path commands.');
          else if (until.kind === 'time' && !(Number.isFinite(until.seconds) && until.seconds >= 0.02 && until.seconds <= 3600)) add(node, 'loop-time', 'Choose a loop time from 0.02 to 3600 seconds.');
          else if (until.kind === 'output') {
            const output = branchOutputs(command).find(output => output.name === until.output);
            if (!until.output || !until.schema || until.value === undefined) add(node, 'loop-incomplete', 'Choose a result and value to loop until.');
            else if (!output) add(node, 'loop-output-unavailable', unavailable('loop result'));
            else if (!robotValueSchemasEqual(output.schema, until.schema)) add(node, 'loop-schema-changed', 'The loop result type changed; repair its comparison.');
            if (until.schema && until.value !== undefined) {
              const error = robotSchemaValueError(until.value, until.schema, 'Loop value');
              if (error) add(node, 'loop-value', error);
            }
          }
        }
      }
      if (node.type === 'group') {
        if (!node.nodes?.length) add(node, 'group-empty', 'Add steps to this group.');
        const conflict = parallelDriveConflict(node);
        if (conflict) add(node, 'parallel-drive', PARALLEL_DRIVE_ERRORS[conflict]);
        for (const child of node.nodes || []) {
          const error = routineGroupChildError(child);
          if (error) add(child, 'group-child', error);
        }
      }
      if (node.type !== 'repeat') return;
      if (!node.nodes?.length) add(node, 'repeat-empty', 'Add steps to this repeat.');
      if (node.times === undefined ? node.until?.source !== 'output' : !Number.isInteger(node.times) || node.times < 1 || node.times > 50) add(node, 'repeat-count', 'Repeat needs a count from 1 to 50 or a command output stop rule.');
      if (node.until?.source === 'condition') predicate(node, node.until);
      if (node.until?.source === 'output') {
        const stop = node.until, producer = node.nodes.find(child => child.id === stop.nodeId && child.type === 'function' && child.cat === 'command');
        if (!producer) add(node, 'stop-producer-scope', 'Choose a command directly inside this repeat.');
        else if (producer.invocation?.loop) add(node, 'stop-producer-loops', 'A repeat stop cannot read a looping command.');
        const command = commands.get(producer?.invocation?.commandId);
        const output = branchOutputs(command).find(output => output.name === stop.output);
        if (!stop.output || !stop.schema || stop.value === undefined) add(node, 'stop-incomplete', 'Choose an output and stop value.');
        if (!output) add(node, 'stop-output-unavailable', unavailable('stop output'));
        else if (stop.schema && !robotValueSchemasEqual(output.schema, stop.schema)) add(node, 'stop-schema-changed', 'The stop output type changed; repair its comparison.');
        if (stop.schema && !(['boolean', 'enum'].includes(stop.schema.kind) ? ['eq'] : ['eq', 'neq', 'lt', 'lte', 'gt', 'gte']).includes(stop.operator)) add(node, 'stop-operator', 'Choose a comparison supported by this output type.');
        if (stop.schema && stop.value !== undefined) {
          const error = robotSchemaValueError(stop.value, stop.schema, 'Stop value');
          if (error) add(node, 'stop-value', error);
        }
      }
      if (!fallsThrough(node.nodes, flowCache)) {
        add(node, 'repeat-stops-first-pass', 'This repeat cannot complete another pass.', 'warning');
        if (node.until) add(node, 'stop-check-unreachable', 'The after-pass stop check is unreachable.', 'warning');
      }
    });
    const stack = [{ nodes: routine?.nodes || [], depth: 0 }]; let visited = 0;
    while (stack.length && visited < 100000) {
      const { nodes, depth } = stack.pop(); if (depth > 64) continue;
      let reachable = true;
      for (const node of nodes) {
        visited++;
        if (!reachable) add(node, 'unreachable', 'This step cannot be reached.', 'warning');
        for (const list of childLists(node)) stack.push({ nodes: list.nodes, depth: depth + 1 });
        if (!fallsThrough([node], flowCache)) reachable = false;
      }
    }
    return issues;
  }

/** A routine command step's command, or null for any other step. */
const commandStepInvocation = (step) => step.kind === 'event' && step.node?.type === 'function' ? step.node.invocation || null : null;

/**
 * The routine's own command steps as a preview run timed them, one per occurrence, for analyzeRoutinePower's
 * `commandSteps` (src/core/planners/trajectoryPower.ts). Path events come from the run's path segments instead. A
 * step routinePowerRun cut short where the routine ended carries that limit (`limitS`) in place of its own.
 */
export function routinePowerCommandSteps(run) {
  return (run?.steps || []).filter(commandStepInvocation).map((step) => {
    const timeoutS = step.limitS ?? step.node.ends?.timeoutS;
    return { t0: step.t0, t1: step.t1, invocation: step.node.invocation, ...(Number.isFinite(timeoutS) ? { timeoutS } : {}) };
  });
}

/** Whether a step's end depends on a condition: an early end (`endWhen`), or a command loop that stops on its output. */
function endsOnCondition(step) {
  const until = commandStepInvocation(step)?.loop?.until;
  return Boolean(step.node?.ends?.endWhen) || Boolean(until && until.kind !== 'time');
}

/** Times closer than this are the same moment (run times add up in floating point). */
const TIME_EPS = 1e-9;

/**
 * A preview run as the routine Power report times it. A command step whose estimate on `robot` makes its length
 * exact (routineCommandStepRunS: its Runs for, or a time loop's runs, within its step time limit) lasts that long, and
 * the steps, paths and groups after it move with it on buildRun's clock. A step that ends on a condition is unknown,
 * whatever its estimate. A step whose run outlasts a time limit set to End routine ends the routine there: steps
 * after it are dropped, and those running beside it in a group stop then too (paths and End steps can't be in a
 * group, so no path is cut). Every other step keeps the preview's timing, and the preview's own run is unchanged.
 * `untimed` lists the steps whose length is still unknown or only bounded by a limit, once per node in run order;
 * `runTimeHelps` marks a command step that a Runs for would time, `condition` one that ends on a condition.
 */
export function routinePowerRun(run, robot) {
  // A run built without a trace can't be retimed; its own untimed steps stand.
  if (!run?.trace) {
    const own = new Map((run?.steps || []).filter((step) => step.timing === 'unknown' || step.timing === 'upperBound')
      .map((step) => [step.nodeId, { nodeId: step.nodeId, node: step.node, runTimeHelps: false, condition: endsOnCondition(step) }]));
    return { run, untimed: [...own.values()] };
  }
  const byOccurrence = new Map(run.steps.map((step) => [step.occurrenceId, step]));
  const clock = routineClock(), timedSteps = [];
  // When a time limit ends the routine, if one does.
  let endS = Infinity;
  for (const it of run.trace) {
    if (it.kind === 'groupStart') { clock.openGroup(it); continue; }
    if (it.kind === 'groupEnd') { clock.closeGroup(); continue; }
    const step = byOccurrence.get(it.occurrenceId);
    // The preview stopped before this point (an invalid step); so does this timeline.
    if (!step) break;
    const t0 = clock.startStep(), invocation = commandStepInvocation(step), condition = endsOnCondition(step), ends = step.node.ends;
    let runS = invocation && !condition ? routineCommandStepRunS(robot, { invocation, timeoutS: ends?.timeoutS }) : undefined;
    // Run times add up in floating point (three 0.1 s runs are 0.30000000000000004 s), so a run that ends at its limit
    // finishes there rather than timing out.
    let timedOut = runS !== undefined && routineCommandStepRunS(robot, { invocation }) > runS + TIME_EPS;
    // A time loop runs at least until its limit, so a step time limit at or before that ends the step exactly then, with
    // or without a Runs for. At a limit equal to the loop's, the last run may finish on time or be cut off: the step
    // ends at that moment either way, but whether End routine fires is unknown, so only that case still needs a Runs for.
    const loopS = invocation && !condition && invocation.loop?.until?.kind === 'time' ? invocation.loop.until.seconds : undefined;
    if (runS === undefined && loopS !== undefined && typeof ends?.timeoutS === 'number') {
      const before = ends.timeoutS < loopS - TIME_EPS, atLoop = !before && ends.timeoutS <= loopS + TIME_EPS;
      if (before || (atLoop && ends.onTimeout !== 'endRoutine')) { runS = ends.timeoutS; timedOut = before; }
    }
    const dur = runS ?? step.dur, timing = runS !== undefined ? 'exact' : step.timing;
    // The limit stops a run that would outlast it; with End routine, nothing after that moment runs.
    if (timedOut && ends?.onTimeout === 'endRoutine') endS = Math.min(endS, t0 + runS);
    timedSteps.push({ ...step, t0, t1: t0 + dur, dur, timing, condition, runTimeHelps: Boolean(invocation && !condition && routineStepTimedByRunTime(invocation)) });
    clock.endStep(dur, timing === 'exact');
  }
  const total = Math.min(clock.finish(), endS);
  const steps = [], segs = [], untimed = new Map();
  const duration = { minS: Math.min(clock.exactS, total), maxS: 0, unknownCount: 0, estimateCount: 0, usesLimits: false };
  for (const { condition, runTimeHelps, ...timed } of timedSteps) {
    if (timed.t0 >= endS) continue;
    const step = timed.t1 > endS ? { ...timed, t1: endS, dur: endS - timed.t0, limitS: endS - timed.t0 } : timed;
    if (step.timing === 'unknown') duration.unknownCount++;
    if (step.timing === 'upperBound') duration.usesLimits = true;
    if ((step.timing === 'unknown' || step.timing === 'upperBound') && !untimed.has(step.nodeId)) untimed.set(step.nodeId, { nodeId: step.nodeId, node: step.node, runTimeHelps, condition });
    if (step.segIdx != null) { segs.push({ ...run.segs[step.segIdx], t0: step.t0, t1: step.t1 }); step.segIdx = segs.length - 1; }
    steps.push(step);
  }
  duration.maxS = duration.unknownCount ? null : total;
  const groupSpans = clock.spans.filter((span) => span.t0 < endS).map((span) => span.t1 > endS ? { ...span, t1: endS } : span);
  return {
    run: { ...run, steps: clock.parallel ? byEndTime(steps) : steps, segs, groupSpans, total, duration },
    untimed: [...untimed.values()],
  };
}
