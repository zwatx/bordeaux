import { useEffect, useRef, useState } from 'react';
import { pushConnectionProblem } from '../../core/project/robots';
import { ROBOT_TARGETS, allowsCustomPassword } from '../../core/robotTargets';
import { focusIfAvailable } from '../lib/focusReturn';
import { linkedPathIds } from '../lib/undoHistory';
import { forgetRobotFile, rememberRobotFile, robotFileStatus, selectedRobotFile } from '../lib/robotFileMemory';
import { isRobotFileName } from '../../core/project/robotFile';

const message = (error) => (error?.message || String(error || 'File transfer failed'))
  .replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^(?:RobotTransportError|Error):\s*/, '');
// Mirrors main's MAX_BDX_BATCH so Include can refuse before discarding a valid review; main stays authoritative.
export const MAX_PUSH_PATHS = 64;
/** Paths connected to `pathIds` through endpoint or shared-point links, outside them, in project order. */
export function linkedOutside(project, pathIds) {
  const chosen = new Set(pathIds), linked = new Set(linkedPathIds(project, pathIds));
  // Pushable is the toolbar's eligibility rule only; main still decides whether the files can be prepared.
  return project.paths.filter((path) => linked.has(path.id) && !chosen.has(path.id))
    .map((path) => ({ id: path.id, name: path.name, pushable: (path.waypoints?.length || 0) >= 2 }));
}
const disconnected = { monitoring: false, reachability: 'unknown' };
const emptyReview = { preview: null, result: null };
// `inspecting` marks a read of a robot-only row (no local path); the dialog opens that read at the list size. The
// result can still be a two-route comparison when the file's saved path ID matches a local path.
const robotFiles = { inventory: null, row: null, inspecting: false, verdicts: {}, comparison: null, copy: null };
const readScope = (scope) => scope?.kind === 'inventory' || scope?.kind === 'compare';
const readPhase = (phase) => ['listing', 'listed', 'list-failed', 'comparing', 'compared', 'compare-failed', 'saving-copy'].includes(phase);
const working = (phase) => ['loading', 'saving', 'probing', 'trusting', 'preparing', 'uploading', 'listing', 'comparing', 'saving-copy'].includes(phase);

/**
 * `onDirectoryChanged` runs after Connect or Save names a push folder, for a host whose command list lives there.
 * `onEndpointChosen` receives the address the user saves or trusts in the connection dialog, for the selected robot.
 */
export function useRobotFilePushController({ getProject, projectKey, catalogKey, bookmarkKey, onDirectoryChanged, onEndpointChosen }) {
  const api = window.bordeauxAPI;
  const [view, setView] = useState({ open: false, phase: 'loading', settings: null, editing: false, connection: null, ...disconnected, probe: null, ...emptyReview, error: '', passwordStatus: { custom: false, persistent: false } });
  const [target, setTarget] = useState('roborio');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('22');
  const [directory, setDirectory] = useState(ROBOT_TARGETS.roborio.defaultDirectory);
  // A typed password replaces the one in effect on Connect or Save; useDefault returns to the robot type's default.
  // Main never sends the password back, only its status.
  const [password, setTypedPassword] = useState('');
  const [useDefault, setUseDefault] = useState(false);
  const state = useRef(view);
  const generation = useRef(0);
  const intent = useRef(null);
  const readId = useRef(null);
  const origin = useRef(null);
  const trusted = useRef(null);
  const source = useRef(getProject); source.current = getProject;
  const context = useRef({ projectKey, catalogKey, bookmarkKey });
  const update = (patch) => { state.current = { ...state.current, ...patch }; setView(state.current); };
  const discard = async (preview) => { if (preview) await api.cancelRobotFiles(preview.operationId); };
  const discardRead = () => {
    const id = readId.current;
    readId.current = null;
    if (id) void api.cancelRobotPathCompare(id).catch(() => undefined);
  };
  const passwordChange = () => !allowsCustomPassword(target) ? { kind: 'keep' } : password ? { kind: 'custom', password } : useDefault ? { kind: 'default' } : { kind: 'keep' };
  const refreshPassword = async () => {
    try { update({ passwordStatus: await api.getRobotFilePassword() }); } catch { /* The status only shapes the field's hint. */ }
  };
  const committedPassword = () => { setTypedPassword(''); setUseDefault(false); return refreshPassword(); };
  // Drafts never outlive the form they were typed in, and a login error is stale once the password changes.
  const discardPasswordDraft = () => { setTypedPassword(''); setUseDefault(false); };
  const setPassword = (value) => { setTypedPassword(value); if (value) setUseDefault(false); if (state.current.error) update({ error: '' }); };
  const useDefaultPassword = () => { setTypedPassword(''); setUseDefault(true); };
  const keepSavedPassword = () => setUseDefault(false);
  const prepare = async () => {
    if (!intent.current) return;
    const request = ++generation.current;
    const captured = intent.current;
    const reading = readScope(captured.scope);
    // Use the live project: the selected robot's address may have changed while pairing.
    const problem = api.robotDeliveryCapabilities?.servedByRobot ? null : pushConnectionProblem(source.current(), state.current.connection?.endpoint ?? null, reading ? 'reading robot files' : 'pushing');
    if (problem) {
      const phase = captured.scope.kind === 'inventory' ? 'list-failed' : reading ? 'compare-failed' : 'failed';
      update({ phase, ...emptyReview, comparison: null, copy: null, error: problem });
      return;
    }
    if (reading) {
      const id = readId.current = crypto.randomUUID();
      const listing = captured.scope.kind === 'inventory';
      update({ phase: listing ? 'listing' : 'comparing', comparison: null, copy: null, error: '' });
      try {
        if (listing) {
          const inventory = await api.listRobotPaths(id, captured.project);
          if (request === generation.current) update({ inventory, phase: 'listed' });
        } else {
          const comparison = await api.compareRobotPath(id, captured.project, captured.pathIds[0], captured.scope.fileName);
          if (request !== generation.current) return;
          const status = comparison.expectedFileName ? 'olderName' : comparison.verdict;
          update({ comparison, verdicts: { ...state.current.verdicts, [comparison.fileName]: status }, phase: 'compared' });
        }
      } catch (error) {
        if (request === generation.current) update({ phase: listing ? 'list-failed' : 'compare-failed', error: message(error),
          ...(captured.scope.fileName && { verdicts: { ...state.current.verdicts, [captured.scope.fileName]: 'readFailed' } }) });
      }
      return;
    }
    update({ phase: 'preparing', ...emptyReview, error: '' });
    // The selected robot's details ride along when the robot isn't known to hold them already, unless the user chose.
    // One whose file name another robot also maps to is never sent (the row says why).
    const file = captured.robotFile, status = file ? robotFileStatus(state.current.connection, file) : null;
    const options = file ? [{ robotFile: !file.conflict && (captured.robotFileChoice ?? status !== 'same') }] : [];
    try {
      const preview = captured.scope.kind === 'routine'
        ? await api.prepareRobotRoutine(captured.project, captured.scope.routineId, ...options)
        : await api.prepareRobotFiles(captured.project, captured.pathIds, ...options);
      if (request !== generation.current || intent.current !== captured) { await discard(preview); return; }
      // The linked and robot file notes are renderer-only annotations; they share the preview's lifecycle and never reach main.
      update({ preview: { ...preview, linked: captured.linked, ...(file ? { robotFile: { ...file, status, included: options[0].robotFile } } : {}) }, phase: 'review' });
    } catch (error) { if (request === generation.current && intent.current === captured) update({ phase: 'failed', error: message(error) }); }
  };
  useEffect(() => {
    let live = true;
    const request = generation.current;
    api.getRobotFileConnection().then((settings) => {
      if (!live || request !== generation.current) return;
      if (settings) { setTarget(settings.endpoint.target); setHost(settings.endpoint.host); setPort(String(settings.endpoint.port)); setDirectory(settings.endpoint.directory); }
      const connection = settings?.hostKeyFingerprint ? settings : null;
      trusted.current = connection;
      update({ settings, connection, phase: 'idle' });
      if (connection && intent.current) void prepare();
      void refreshPassword();
    }).catch((error) => { if (live && request === generation.current) update({ phase: 'idle', error: message(error) }); });
    return () => { live = false; generation.current += 1; discardRead(); };
  }, []);
  useEffect(() => {
    // Remembered SSH trust is not evidence of a live robot. Start only after explicit Connect or Upload,
    // never when restoring an address or saving locally. Checks do not invalidate immutable file reviews.
    if (!view.monitoring || !view.connection || !api.checkRobotFileConnection) return;
    let live = true, timer;
    const checkedConnection = view.connection;
    const check = async () => {
      if (!live || !state.current.monitoring || state.current.connection !== checkedConnection) return;
      if (!working(state.current.phase)) {
        const request = generation.current;
        let observed = null;
        try { observed = await api.checkRobotFileConnection(); } catch { /* Offline is an ordinary state. */ }
        if (!live || !state.current.monitoring || state.current.connection !== checkedConnection) return;
        const matches = observed?.endpoint.host === checkedConnection.endpoint.host && observed?.endpoint.port === checkedConnection.endpoint.port
          && observed?.hostKeyFingerprint === checkedConnection.hostKeyFingerprint;
        if (request === generation.current) update({ reachability: matches ? 'online' : 'offline' });
      }
      if (live) timer = setTimeout(check, 5_000);
    };
    timer = setTimeout(check, 5_000);
    return () => { live = false; clearTimeout(timer); };
  }, [view.monitoring, view.connection]);
  useEffect(() => {
    const previous = context.current;
    context.current = { projectKey, catalogKey, bookmarkKey };
    if (previous.projectKey === projectKey && previous.catalogKey === catalogKey && previous.bookmarkKey === bookmarkKey) return;
    if (readScope(intent.current?.scope)) {
      intent.current = null;
      discardRead();
      if (readPhase(state.current.phase) || state.current.phase === 'preparing') {
        generation.current += 1;
        update({ ...robotFiles, phase: 'list-failed', error: 'The project changed. Refresh to list paths for the current project.' });
      }
      return;
    }
    // Only a push captured from the previous project is stale; the connection itself, and its views, are not.
    const captured = intent.current || state.current.preview || state.current.phase === 'preparing';
    intent.current = null;
    // An already confirmed upload owns its immutable files even after navigation.
    if (!captured || state.current.phase === 'uploading' || state.current.phase === 'saving') return;
    generation.current += 1;
    void discard(state.current.preview).catch(() => undefined);
    update({ ...emptyReview, phase: 'idle', error: 'The project changed. Choose Push again to review the current files.' });
  }, [projectKey, catalogKey, bookmarkKey]);
  // A folder still at the previous type's default follows the new type; a folder the user typed stays.
  // A login error is about the previous type, so choosing another one clears it.
  const chooseTarget = (next) => {
    if (next === target || !ROBOT_TARGETS[next]) return;
    const current = directory.trim();
    if (!current || current === ROBOT_TARGETS[target].defaultDirectory) setDirectory(ROBOT_TARGETS[next].defaultDirectory);
    setTarget(next);
    update({ error: '' });
  };
  const show = () => { if (!state.current.open) origin.current = document.activeElement; update({ open: true }); };
  const returnFocus = () => focusIfAvailable(origin.current);
  const close = () => {
    if (state.current.phase === 'saving-copy') return;
    const reading = readScope(intent.current?.scope) || readPhase(state.current.phase);
    if (reading) {
      intent.current = null;
      discardRead();
      if (readPhase(state.current.phase) || state.current.phase === 'preparing') {
        generation.current += 1;
        update({ ...robotFiles, phase: state.current.result ? 'transferred' : 'idle', error: '' });
      }
    }
    discardPasswordDraft();
    if (['probing', 'identity'].includes(state.current.phase)) {
      generation.current += 1;
      void api.cancelRobotFileProbe().catch(() => {});
      update({ probe: null, phase: 'idle' });
    }
    update({ open: false });
  };
  const requestPush = async (scope, robotFileChoice = null) => {
    show();
    if (working(state.current.phase) && state.current.phase !== 'loading') return;
    const reading = readScope(scope);
    if (!reading && !['paths', 'routine'].includes(scope?.kind)) {
      intent.current = null;
      void discard(state.current.preview).catch(() => undefined);
      update({ error: 'Choose paths or one routine to push.', phase: 'unsupported', ...emptyReview }); return;
    }
    if (!reading && (scope.kind === 'routine' ? !scope.routineId : !scope.pathIds?.length)) { intent.current = null; update({ error: 'Select paths or one routine to push.', phase: 'failed', preview: null }); return; }
    const previous = state.current.preview;
    discardRead();
    const project = structuredClone(source.current()), pathIds = [...(scope.pathIds ?? [])];
    const captured = intent.current = { project, scope: structuredClone(scope), pathIds, projectKey, linked: scope.kind === 'paths' ? linkedOutside(project, pathIds) : [],
      robotFile: reading ? null : selectedRobotFile(project), robotFileChoice };
    const request = generation.current;
    const wasLoading = state.current.phase === 'loading';
    const detail = scope.kind === 'compare' && scope.fileName;
    update({ ...(reading ? { preview: null } : emptyReview), ...(detail ? { row: scope.fileName, inspecting: !pathIds.length, comparison: null, copy: null } : robotFiles),
      error: '', phase: wasLoading ? 'loading' : 'preparing' });
    try { await discard(previous); }
    catch (error) { if (request === generation.current && intent.current === captured) update({ phase: reading ? 'list-failed' : 'failed', error: message(error) }); return; }
    if (request !== generation.current || intent.current !== captured) return;
    if (state.current.connection) await prepare();
    else if (!wasLoading) update({ phase: 'idle' });
  };
  // The connection view, not the receipt of a finished push. A review waiting for confirmation stays.
  const openConnection = () => {
    if (state.current.phase === 'transferred') { intent.current = null; update({ ...emptyReview, phase: 'idle', error: '' }); }
    show();
  };
  const openRobotFiles = () => requestPush({ kind: 'inventory' });
  const openRobotRow = (row) => requestPush(row.robot
    ? { kind: 'compare', fileName: row.fileName, pathIds: row.pathId ? [row.pathId] : [] }
    : { kind: 'paths', pathIds: [row.pathId] });
  const backToRobotFiles = () => {
    if (!state.current.inventory || state.current.phase === 'saving-copy') return;
    generation.current += 1;
    discardRead();
    update({ phase: 'listed', comparison: null, copy: null, error: '' });
  };
  const probeRobot = async () => {
    if (working(state.current.phase)) return;
    const request = ++generation.current;
    update({ phase: 'probing', probe: null, error: '', ...disconnected });
    try {
      const probe = await api.probeRobotFiles({ target, host: host.trim(), port: Number(port), directory: directory.trim() }, passwordChange());
      if (request !== generation.current) return;
      onDirectoryChanged?.();
      update({ probe, phase: 'identity' });
      const saved = trusted.current;
      if (saved?.endpoint.host === probe.endpoint.host && saved.endpoint.port === probe.endpoint.port
        && saved.hostKeyFingerprint === probe.hostKeyFingerprint) await acceptPairing(probe, request);
    } catch (error) { if (request === generation.current) update({ phase: 'idle', error: message(error) }); }
  };
  // An address belongs to the project and robot it was entered for. If either changed meanwhile, the project keeps its own.
  const endpointChosen = (endpoint, owner) => { if (context.current.projectKey === owner) onEndpointChosen?.(endpoint); };
  const saveSettings = async () => {
    if (working(state.current.phase)) return;
    const request = ++generation.current;
    update({ phase: 'saving', error: '' });
    try {
      const settings = await api.saveRobotFileSettings({ target, host: host.trim(), port: Number(port), directory: directory.trim() }, passwordChange());
      if (request !== generation.current) return;
      onDirectoryChanged?.();
      const connection = settings.hostKeyFingerprint ? settings : null;
      trusted.current = connection;
      intent.current = null;
      setTarget(settings.endpoint.target); setHost(settings.endpoint.host); setPort(String(settings.endpoint.port)); setDirectory(settings.endpoint.directory);
      endpointChosen(settings.endpoint, projectKey);
      update({ settings, connection, editing: false, probe: null, ...emptyReview, phase: 'idle', ...disconnected });
      await committedPassword();
    } catch (error) { if (request === generation.current) update({ phase: 'idle', error: message(error) }); }
  };
  // Saves a new push folder for the robot already in use, without changing which robot that is. Returns whether it saved.
  // An editor served by the robot uses this: the folder is the only choice there, and it is not a project robot address.
  const saveDirectory = async (raw) => {
    const directory = String(raw ?? '').trim(), endpoint = state.current.settings?.endpoint;
    if (!directory || !endpoint || working(state.current.phase)) return false;
    const request = ++generation.current;
    update({ phase: 'saving', error: '' });
    try {
      const settings = await api.saveRobotFileSettings({ ...endpoint, directory }, { kind: 'keep' });
      if (request !== generation.current) return false;
      onDirectoryChanged?.();
      const connection = settings.hostKeyFingerprint ? settings : null;
      trusted.current = connection;
      setDirectory(settings.endpoint.directory);
      update({ settings, connection, phase: 'idle', error: '' });
      return true;
    } catch (error) { if (request === generation.current) update({ phase: 'idle', error: message(error) }); return false; }
  };
  // Makes a project robot's address active when the selected robot changes, or clears it (null) for a robot without
  // one. It never contacts the robot, and it waits for running work, its own switches included: it is busy while it
  // runs, and the caller asks again with the latest robot once `busy` clears. It also cancels a review that was
  // waiting. After a failed switch it shows what this computer really has active. Returns whether the switch succeeded.
  const useEndpoint = async (endpoint) => {
    if (!api.useRobotFileEndpoint || working(state.current.phase)) return false;
    const request = ++generation.current;
    intent.current = null;
    update({ ...emptyReview, phase: 'saving', error: '' });
    let settings, error = '';
    try { settings = await api.useRobotFileEndpoint(endpoint); }
    catch (failure) { error = message(failure); settings = await api.getRobotFileConnection().catch(() => null); }
    if (request !== generation.current) return false;
    const connection = settings?.hostKeyFingerprint ? settings : null;
    trusted.current = connection;
    // A robot without an active address starts an empty form for its own address, keeping the robot type last chosen.
    if (settings) { setTarget(settings.endpoint.target); setHost(settings.endpoint.host); setPort(String(settings.endpoint.port)); setDirectory(settings.endpoint.directory); }
    else { setHost(''); setPort('22'); setDirectory(ROBOT_TARGETS[state.current.settings?.endpoint.target ?? target].defaultDirectory); }
    update({ settings, connection, editing: false, probe: null, ...emptyReview, phase: 'idle', error, ...disconnected });
    void refreshPassword();
    return !error;
  };
  const acceptPairing = async (probe, request) => {
    update({ phase: 'trusting', error: '' });
    try {
      const connection = await api.trustRobotFiles(probe.hostKeyFingerprint);
      if (request !== generation.current) return;
      trusted.current = connection;
      endpointChosen(connection.endpoint, projectKey);
      update({ settings: connection, connection, editing: false, probe: null, phase: 'idle', monitoring: true, reachability: 'online' });
      await committedPassword();
      if (intent.current) await prepare();
    } catch (error) { if (request === generation.current) update({ phase: 'identity', error: message(error) }); }
  };
  const confirmPairing = async () => {
    if (working(state.current.phase) || !state.current.probe) return;
    await acceptPairing(state.current.probe, ++generation.current);
  };
  const saveCopy = async () => {
    if (state.current.phase !== 'compared' || !state.current.comparison?.robot) return;
    const request = generation.current, id = readId.current;
    update({ phase: 'saving-copy', error: '', copy: null });
    try {
      const copy = await api.saveRobotPathCopy(id);
      if (request === generation.current) update({ phase: 'compared', copy: copy.canceled ? null : copy });
    } catch (error) {
      if (request === generation.current) update({ phase: 'compared', error: message(error) });
    }
  };
  const confirmPush = async () => {
    if (state.current.phase !== 'review' || !state.current.preview) return;
    const operationId = state.current.preview.operationId;
    generation.current += 1; // Older liveness evidence cannot override this transfer's result.
    update({ phase: 'uploading', error: '' });
    const reviewed = state.current.preview;
    try {
      const result = await api.confirmRobotFiles(operationId);
      intent.current = null;
      // The robot now holds these verified bytes, so the next Push leaves an unchanged robot file out by default.
      for (const file of result.files ?? []) if (isRobotFileName(file.fileName)) rememberRobotFile(reviewed.connection, file.fileName, file.sha256);
      update({ result, preview: null, phase: 'transferred', monitoring: true, reachability: 'online' });
    }
    catch (error) {
      // The transfer may have replaced a reviewed robot file, or failed to read it back: what the robot holds under
      // that name is no longer known, so the next Push mustn't call it the same.
      for (const file of reviewed.files ?? []) if (isRobotFileName(file.fileName)) forgetRobotFile(reviewed.connection, file.fileName);
      update({ phase: 'failed', error: message(error), reachability: 'offline' });
    }
  };
  const cancel = async () => {
    const preview = state.current.preview;
    if (!preview) return;
    const uploading = state.current.phase === 'uploading';
    if (!uploading) update({ phase: 'preparing' });
    try {
      const answer = await api.cancelRobotFiles(preview.operationId);
      if (state.current.preview?.operationId !== preview.operationId) return;
      // Canceling a review is a way out, not a destination: close and return focus.
      if (answer.canceled && !uploading) { intent.current = null; update({ preview: null, phase: 'cancelled', open: false }); }
      else if (!answer.canceled) update({ error: 'Transfer can no longer be canceled. Wait for its verified result.', ...(!uploading ? { phase: 'review' } : {}) });
      // Keep the upload locked until its confirmation promise settles.
    } catch (error) {
      // A late failure for an operation that navigation or a new review already replaced changes nothing.
      if (state.current.preview?.operationId !== preview.operationId) return;
      update({ error: message(error), ...(!uploading ? { phase: 'review' } : {}) });
    }
  };
  // Widens this review only: the same captured project with its linked, pushable paths added, then a new review.
  const includeLinked = async (operationId) => {
    const captured = intent.current, reviewed = state.current.preview;
    if (state.current.phase !== 'review' || !captured || captured.scope.kind !== 'paths' || reviewed?.operationId !== operationId) return;
    const add = new Set(captured.linked.filter((path) => path.pushable).map((path) => path.id));
    if (!add.size) return;
    const pathIds = captured.project.paths.map((path) => path.id).filter((id) => add.has(id) || captured.pathIds.includes(id));
    if (pathIds.length > MAX_PUSH_PATHS) { update({ error: 'Push sends at most ' + MAX_PUSH_PATHS + ' paths at once. Including these would make ' + pathIds.length + '.' }); return; }
    const next = intent.current = { project: captured.project, scope: { kind: 'paths', pathIds }, pathIds, projectKey: captured.projectKey, linked: linkedOutside(captured.project, pathIds),
      robotFile: captured.robotFile, robotFileChoice: captured.robotFileChoice };
    const request = ++generation.current;
    update({ phase: 'preparing', ...emptyReview, error: '' });
    try { await discard(reviewed); }
    catch (error) { if (request === generation.current && intent.current === next) update({ phase: 'failed', error: message(error) }); return; }
    if (request === generation.current && intent.current === next) await prepare();
  };
  // Adds or leaves out the robot's .robot file: the same captured project and paths, then a new review.
  const includeRobotFile = async (operationId, included) => {
    const captured = intent.current, reviewed = state.current.preview;
    if (state.current.phase !== 'review' || !captured?.robotFile || captured.robotFile.conflict || reviewed?.operationId !== operationId || reviewed.robotFile?.included === included) return;
    captured.robotFileChoice = included;
    const request = ++generation.current;
    update({ phase: 'preparing', ...emptyReview, error: '' });
    try { await discard(reviewed); }
    catch (error) { if (request === generation.current && intent.current === captured) update({ phase: 'failed', error: message(error) }); return; }
    if (request === generation.current && intent.current === captured) await prepare();
  };
  const chooseAnotherRobot = async () => {
    if (working(state.current.phase)) return;
    const request = ++generation.current;
    const previous = state.current;
    if (previous.inventory && intent.current) intent.current.scope = { kind: 'inventory' };
    discardRead();
    update({ phase: 'preparing' });
    try { await discard(previous.preview); if (request === generation.current) update({ ...robotFiles, editing: true, connection: null, probe: null, ...emptyReview, phase: 'idle', error: '', ...disconnected }); }
    catch (error) { if (request === generation.current) update({ phase: previous.phase, error: message(error) }); }
  };
  // Edit from the summary starts a fresh form. Back from identity and Change in a review keep the drafts,
  // so the next Connect still uses the password the user typed or the pending default.
  const editConnection = async () => { discardPasswordDraft(); await chooseAnotherRobot(); };
  const connectionHome = async () => {
    if (working(state.current.phase)) return;
    intent.current = null;
    const request = ++generation.current;
    const previous = state.current;
    discardRead();
    update({ phase: 'preparing' });
    try { await discard(previous.preview); if (request === generation.current) update({ ...emptyReview, phase: 'idle', error: '' }); }
    catch (error) { if (request === generation.current) update({ phase: previous.phase, error: message(error) }); }
  };
  return { ...view, fileTransfer: true, robotFilesAvailable: Boolean(api.listRobotPaths), target, chooseTarget, host, setHost, port, setPort, directory, setDirectory, password, setPassword, useDefault, useDefaultPassword, keepSavedPassword,
    busy: working(view.phase), canRetry: Boolean(intent.current), desktopAvailable: true, deliveryAvailable: true,
    servedByRobot: api.robotDeliveryCapabilities?.servedByRobot === true,
    pairing: view.settings,
    connectionLabel: working(view.phase) ? 'Working…' : view.settings ? view.settings.endpoint.host + (view.reachability === 'online' ? ' · connected' : view.reachability === 'offline' ? ' · disconnected' : ' · not connected') : 'Not set up',
    itemStatus: (kind, id) => working(view.phase) && !readScope(intent.current?.scope) && intent.current?.projectKey === projectKey && (kind === 'path' ? intent.current.pathIds.includes(id) : kind === 'routine' && intent.current.scope.routineId === id)
      ? { label: view.phase === 'uploading' ? 'Uploading' : 'Preparing', detail: 'Selected for SFTP upload.', tone: 'pending' }
      : { label: 'Local', detail: 'Saved locally. Push uploads the selected files over SFTP.', tone: 'muted' },
    openConnection, close, returnFocus, useEndpoint, saveDirectory, requestPush, probeRobot, saveSettings, saveCopy, openRobotFiles, openRobotRow, backToRobotFiles, confirmPairing, confirmPush, cancel, includeLinked, includeRobotFile, chooseAnotherRobot, editConnection, connectionHome,
    retry: () => intent.current && requestPush(intent.current.scope, intent.current.robotFileChoice) };
}
