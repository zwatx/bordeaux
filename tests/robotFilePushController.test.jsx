import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const hooks = vi.hoisted(() => ({ values: [], cursor: 0, effects: [], cleanups: [] }));
vi.mock('react', async (original) => ({
  ...await original(),
  useState(initial) {
    const index = hooks.cursor++;
    if (!(index in hooks.values)) hooks.values[index] = typeof initial === 'function' ? initial() : initial;
    return [hooks.values[index], (value) => { hooks.values[index] = typeof value === 'function' ? value(hooks.values[index]) : value; }];
  },
  useRef(initial) {
    const index = hooks.cursor++;
    if (!(index in hooks.values)) hooks.values[index] = { current: initial };
    return hooks.values[index];
  },
  useEffect(effect, dependencies = []) {
    const index = hooks.cursor++;
    const previous = hooks.values[index];
    if (!previous || dependencies.some((value, item) => value !== previous[item])) hooks.effects.push(effect);
    hooks.values[index] = dependencies;
  },
}));
import { MAX_PUSH_PATHS, linkedOutside, useRobotFilePushController } from '../src/renderer/components/useRobotFilePushController';
import { useRobotPushController } from '../src/renderer/components/useRobotPushController';
import { DEFAULT_ROBOT_PATH_DIRECTORY } from '../src/core/robotFileDelivery';
const connection = { endpoint: { target: 'roborio', host: 'robot.local', port: 22, directory: DEFAULT_ROBOT_PATH_DIRECTORY }, hostKeyFingerprint: 'SHA256:test' };
const preview = { operationId: 'one', connection, files: [{ pathId: 'A', name: 'A', fileName: 'A.bdx', size: 64, sha256: 'abc' }] };
let bridge, project, props;
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
function render(hook = useRobotFilePushController) {
  hooks.cursor = 0;
  const controller = hook(props);
  for (const effect of hooks.effects.splice(0)) { const cleanup = effect(); if (cleanup) hooks.cleanups.push(cleanup); }
  return controller;
}
beforeEach(() => {
  hooks.values = []; hooks.effects = []; hooks.cleanups = [];
  project = { paths: [{ id: 'A', name: 'Original' }], routines: [] };
  props = { getProject: () => project, projectKey: 'project', catalogKey: 'catalog' };
  bridge = { getRobotFileConnection: vi.fn(async () => connection), saveRobotFileSettings: vi.fn(async endpoint => ({ endpoint })), prepareRobotFiles: vi.fn(async () => preview),
    confirmRobotFiles: vi.fn(async () => ({ state: 'transferred', files: preview.files, directory: connection.endpoint.directory })),
    cancelRobotFileProbe: vi.fn(async () => undefined), cancelRobotFiles: vi.fn(async () => ({ canceled: true })), probeRobotFiles: vi.fn(async () => connection), trustRobotFiles: vi.fn(async () => connection) };
  vi.stubGlobal('window', { bordeauxAPI: bridge }); vi.stubGlobal('document', { activeElement: null });
  vi.stubGlobal('requestAnimationFrame', (callback) => callback());
});
afterEach(() => { for (const cleanup of hooks.cleanups) cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const ready = async () => { render(); await Promise.resolve(); return render(); };
const prepare = async () => { const c = await ready(); await c.requestPush({ kind: 'paths', pathIds: ['A'] }); return render(); };
describe('SFTP file push controller', () => {
  it('monitors only after explicit connection or upload, clears stale green, and recovers without losing the receipt', async () => {
    vi.useFakeTimers();
    bridge.checkRobotFileConnection = vi.fn(async () => connection);
    await ready();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(bridge.checkRobotFileConnection).not.toHaveBeenCalled();
    expect(render().reachability).toBe('unknown');
    await render().requestPush({ kind: 'paths', pathIds: ['A'] });
    await render().confirmPush();
    const receipt = render().result;
    expect(render().reachability).toBe('online');
    bridge.checkRobotFileConnection.mockResolvedValueOnce(null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(render()).toMatchObject({ reachability: 'offline', phase: 'transferred', result: receipt, connection });
    expect(render().connectionLabel).toContain('disconnected');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(render().reachability).toBe('online');
    expect(bridge.confirmRobotFiles).toHaveBeenCalledTimes(1);
    await render().chooseAnotherRobot(); render();
    const checks = bridge.checkRobotFileConnection.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bridge.checkRobotFileConnection).toHaveBeenCalledTimes(checks);
  });
  it('ignores a late liveness reply after editing the destination', async () => {
    vi.useFakeTimers();
    const pending = deferred();
    bridge.checkRobotFileConnection = vi.fn(() => pending.promise);
    await prepare(); await render().confirmPush(); render();
    await vi.advanceTimersByTimeAsync(5_000);
    await render().chooseAnotherRobot(); render();
    pending.resolve(connection); await Promise.resolve();
    expect(render()).toMatchObject({ reachability: 'unknown', connection: null, editing: true });
  });
  it('does not let an older liveness failure overwrite a newer successful upload', async () => {
    vi.useFakeTimers();
    const pending = deferred();
    bridge.checkRobotFileConnection = vi.fn(() => pending.promise);
    await prepare(); await render().confirmPush(); render();
    await vi.advanceTimersByTimeAsync(5_000);
    await render().requestPush({ kind: 'paths', pathIds: ['A'] });
    await render().confirmPush();
    pending.resolve(null); await Promise.resolve();
    expect(render()).toMatchObject({ reachability: 'online', phase: 'transferred' });
    expect(bridge.confirmRobotFiles).toHaveBeenCalledTimes(2);
  });
  it('moves a default folder to the new robot type and sends the type with Connect and Save', async () => {
    await ready(); await render().chooseAnotherRobot();
    render().chooseTarget('systemcore');
    expect(render()).toMatchObject({ target: 'systemcore', directory: '/home/systemcore/bordeaux/paths' });
    render().setHost('robot.local');
    await render().probeRobot();
    expect(bridge.probeRobotFiles).toHaveBeenCalledExactlyOnceWith({ target: 'systemcore', host: 'robot.local', port: 22, directory: '/home/systemcore/bordeaux/paths' }, { kind: 'keep' });
    await render().chooseAnotherRobot();
    await render().saveSettings();
    expect(bridge.saveRobotFileSettings).toHaveBeenCalledExactlyOnceWith({ target: 'systemcore', host: 'robot.local', port: 22, directory: '/home/systemcore/bordeaux/paths' }, { kind: 'keep' });
  });
  it('connects with a typed Systemcore password, clears it after trust and shows the saved status', async () => {
    bridge.getRobotFilePassword = vi.fn(async () => ({ custom: false, persistent: true }));
    await ready(); await render().chooseAnotherRobot();
    render().chooseTarget('systemcore'); render().setHost('robot.local'); render().setPassword('team-2468');
    const systemcore = { endpoint: { target: 'systemcore', host: 'robot.local', port: 22, directory: '/home/systemcore/bordeaux/paths' }, hostKeyFingerprint: 'SHA256:other' };
    bridge.probeRobotFiles = vi.fn(async () => systemcore); bridge.trustRobotFiles = vi.fn(async () => systemcore);
    bridge.getRobotFilePassword = vi.fn(async () => ({ custom: true, persistent: true }));
    await render().probeRobot();
    expect(bridge.probeRobotFiles).toHaveBeenCalledExactlyOnceWith(systemcore.endpoint, { kind: 'custom', password: 'team-2468' });
    await render().confirmPairing();
    expect(render()).toMatchObject({ password: '', useDefault: false, passwordStatus: { custom: true, persistent: true } });
  });
  it('sends the default password after Use default, and never a custom one for a roboRIO', async () => {
    await ready(); await render().chooseAnotherRobot();
    render().chooseTarget('systemcore'); render().setPassword('typed'); render().useDefaultPassword();
    expect(render()).toMatchObject({ password: '', useDefault: true });
    await render().saveSettings();
    expect(bridge.saveRobotFileSettings.mock.calls[0][1]).toEqual({ kind: 'default' });
    await render().chooseAnotherRobot();
    render().chooseTarget('roborio'); render().setPassword('typed');
    await render().saveSettings();
    expect(bridge.saveRobotFileSettings.mock.calls[1][1]).toEqual({ kind: 'keep' });
  });
  it('clears a login error when another robot type is chosen', async () => {
    await ready(); await render().chooseAnotherRobot();
    bridge.probeRobotFiles = vi.fn(async () => { throw new Error('roboRIO login refused; check the robot type. The robot rejected SSH login for admin.'); });
    render().setHost('robot.local');
    await render().probeRobot();
    expect(render().error).toMatch(/roboRIO login refused/);
    render().chooseTarget('systemcore');
    expect(render().error).toBe('');
  });
  it('keeps a typed password through Back from identity, so the next Connect still sends it', async () => {
    await ready(); await render().chooseAnotherRobot();
    render().chooseTarget('systemcore'); render().setHost('robot.local'); render().setPassword('team-2468');
    const systemcore = { endpoint: { target: 'systemcore', host: 'robot.local', port: 22, directory: '/home/systemcore/bordeaux/paths' }, hostKeyFingerprint: 'SHA256:other' };
    bridge.probeRobotFiles = vi.fn(async () => systemcore);
    await render().probeRobot();
    expect(render().phase).toBe('identity');
    await render().chooseAnotherRobot();
    expect(render().password).toBe('team-2468');
    await render().probeRobot();
    expect(bridge.probeRobotFiles.mock.calls[1][1]).toEqual({ kind: 'custom', password: 'team-2468' });
  });
  it('closing a delayed Connect invalidates automatic trust and its typed password', async () => {
    await ready();
    bridge.cancelRobotFileProbe = vi.fn(async () => undefined);
    const pending = deferred(); bridge.probeRobotFiles.mockReturnValueOnce(pending.promise);
    render().openConnection(); render().setPassword('draft');
    const connecting = render().probeRobot();
    render().close(); render().openConnection();
    pending.resolve(connection); await connecting;
    expect(bridge.trustRobotFiles).not.toHaveBeenCalled();
    expect(bridge.cancelRobotFileProbe).toHaveBeenCalledOnce();
    expect(render()).toMatchObject({ phase: 'idle', probe: null, password: '', open: true });
  });
  it('closing identity discards the pending login across reopen', async () => {
    await ready();
    bridge.cancelRobotFileProbe = vi.fn(async () => undefined);
    bridge.probeRobotFiles.mockResolvedValueOnce({ ...connection, hostKeyFingerprint: 'SHA256:different' });
    render().setPassword('draft'); await render().probeRobot();
    expect(render().phase).toBe('identity');
    render().close(); render().openConnection(); await render().confirmPairing();
    expect(bridge.trustRobotFiles).not.toHaveBeenCalled();
    expect(bridge.cancelRobotFileProbe).toHaveBeenCalledOnce();
    expect(render()).toMatchObject({ phase: 'idle', probe: null, password: '', open: true });
  });
  it('discards password drafts when the dialog closes or Edit opens, and clears a login error on typing', async () => {
    await ready(); await render().chooseAnotherRobot();
    render().chooseTarget('systemcore'); render().setPassword('typed');
    render().close();
    expect(render()).toMatchObject({ password: '', useDefault: false });
    render().useDefaultPassword(); render().keepSavedPassword();
    expect(render().useDefault).toBe(false);
    render().useDefaultPassword();
    await render().editConnection();
    expect(render()).toMatchObject({ password: '', useDefault: false });
    bridge.probeRobotFiles = vi.fn(async () => { throw new Error('Systemcore login refused; check the robot type and password.'); });
    render().setHost('robot.local');
    await render().probeRobot();
    expect(render().error).toMatch(/login refused/);
    render().setPassword('x');
    expect(render().error).toBe('');
  });
  it('keeps a typed folder when the robot type changes', async () => {
    await ready(); await render().chooseAnotherRobot();
    render().setDirectory('/home/lvuser/practice');
    render().chooseTarget('systemcore');
    expect(render()).toMatchObject({ target: 'systemcore', directory: '/home/lvuser/practice' });
    render().chooseTarget('roborio');
    expect(render()).toMatchObject({ target: 'roborio', directory: '/home/lvuser/practice' });
  });
  // A project robot's address: the controller switches without contacting the robot, waits while busy, drops a waiting
  // review, and reports addresses the user saves or trusts so App can store them on the selected robot.
  it('makes a project robot address active without probing, and drops a waiting review', async () => {
    const practice = { target: 'roborio', host: 'practice.local', port: 22, directory: DEFAULT_ROBOT_PATH_DIRECTORY };
    bridge.useRobotFileEndpoint = vi.fn(async (endpoint) => ({ endpoint }));
    await ready(); await render().requestPush({ kind: 'paths', pathIds: ['A'] });
    expect(render().preview).toMatchObject(preview);
    await render().useEndpoint(practice);
    expect(bridge.useRobotFileEndpoint).toHaveBeenCalledExactlyOnceWith(practice);
    expect(render()).toMatchObject({ phase: 'idle', connection: null, preview: null, pairing: { endpoint: practice }, host: 'practice.local' });
    for (const name of ['probeRobotFiles', 'trustRobotFiles', 'confirmRobotFiles']) expect(bridge[name]).not.toHaveBeenCalled();
    bridge.useRobotFileEndpoint.mockResolvedValueOnce(connection);
    await render().useEndpoint(connection.endpoint);
    expect(render()).toMatchObject({ connection, pairing: connection });    bridge.useRobotFileEndpoint.mockResolvedValueOnce(null);
    await render().useEndpoint(null);
    expect(bridge.useRobotFileEndpoint).toHaveBeenLastCalledWith(null);
    expect(render()).toMatchObject({ connection: null, pairing: null, host: '', port: '22', directory: DEFAULT_ROBOT_PATH_DIRECTORY, connectionLabel: 'Not set up' });
  });
  it('shows what is really active after a failed switch, and stays busy while a switch runs', async () => {
    const switching = deferred(); bridge.useRobotFileEndpoint = vi.fn(() => switching.promise);
    await ready();
    const first = render().useEndpoint({ ...connection.endpoint, host: 'practice.local' });
    expect(render().busy).toBe(true);
    // A second selection made meanwhile waits: the caller asks again once busy clears.
    await render().useEndpoint({ ...connection.endpoint, host: 'third.local' });
    expect(bridge.useRobotFileEndpoint).toHaveBeenCalledTimes(1);
    bridge.getRobotFileConnection.mockResolvedValueOnce(null);
    switching.reject(new Error('Robot path directory is outside the allowed folders')); await first;
    expect(render()).toMatchObject({ busy: false, connection: null, pairing: null, host: '', port: '22', error: 'Robot path directory is outside the allowed folders' });
  });
  it('refuses a push when the selected robot has another address than the active connection', async () => {
    const listed = (robotConnection) => ({ ...project, activeRobotId: 'practice', robots: [{ id: 'practice', name: 'Practice bot', ...(robotConnection ? { connection: robotConnection } : {}) }] });
    project = listed({ ...connection.endpoint, host: 'practice.local' });
    await ready(); await render().requestPush({ kind: 'paths', pathIds: ['A'] });
    expect(bridge.prepareRobotFiles).not.toHaveBeenCalled();
    expect(render()).toMatchObject({ phase: 'failed', preview: null });
    expect(render().error).toMatch(/Practice bot/);
    project = listed(connection.endpoint);
    await render().requestPush({ kind: 'paths', pathIds: ['A'] });
    expect(render().preview).toMatchObject(preview);
  });
  it('refuses inventory and Compare when the active address belongs to another robot', async () => {
    project = { ...project, activeRobotId: 'practice', robots: [{ id: 'practice', name: 'Practice bot',
      connection: { ...connection.endpoint, host: 'practice.local' } }] };
    bridge.listRobotPaths = vi.fn();
    bridge.compareRobotPath = vi.fn();
    await ready();
    await render().openRobotFiles();
    expect(render()).toMatchObject({ phase: 'list-failed', error: expect.stringContaining('Practice bot') });
    await render().requestPush({ kind: 'compare', pathIds: ['A'] });
    expect(render()).toMatchObject({ phase: 'compare-failed', error: expect.stringContaining('Practice bot') });
    expect(bridge.listRobotPaths).not.toHaveBeenCalled();
    expect(bridge.compareRobotPath).not.toHaveBeenCalled();
  });
  it('waits for a running upload before switching robot addresses', async () => {
    bridge.useRobotFileEndpoint = vi.fn(async (endpoint) => ({ endpoint }));
    const upload = deferred(); bridge.confirmRobotFiles = vi.fn(() => upload.promise);
    await ready(); await render().requestPush({ kind: 'paths', pathIds: ['A'] });
    const confirming = render().confirmPush();
    await render().useEndpoint({ ...connection.endpoint, host: 'practice.local' });
    expect(bridge.useRobotFileEndpoint).not.toHaveBeenCalled();
    upload.resolve({ state: 'transferred', files: preview.files, directory: connection.endpoint.directory }); await confirming;
  });
  it('keeps an address saved for one project out of the next', async () => {
    props.onEndpointChosen = vi.fn();
    const saved = deferred();
    bridge.saveRobotFileSettings = vi.fn(() => saved.promise);
    await ready();
    const saving = render().saveSettings();
    props.projectKey = 'next'; render();
    saved.resolve(connection); await saving;
    expect(render()).toMatchObject({ phase: 'idle', settings: connection });
    expect(props.onEndpointChosen).not.toHaveBeenCalled();
  });
  it('reports whether a switch succeeded', async () => {
    bridge.useRobotFileEndpoint = vi.fn(async () => connection);
    await ready();
    expect(await render().useEndpoint(connection.endpoint)).toBe(true);
    bridge.useRobotFileEndpoint = vi.fn(async () => { throw new Error('refused'); });
    expect(await render().useEndpoint(connection.endpoint)).toBe(false);
  });
  it('saves only a new push folder, without reporting it as a robot address', async () => {
    props.onEndpointChosen = vi.fn();
    await ready();
    expect(await render().saveDirectory('  /home/lvuser/practice  ')).toBe(true);
    expect(bridge.saveRobotFileSettings).toHaveBeenCalledExactlyOnceWith({ ...connection.endpoint, directory: '/home/lvuser/practice' }, { kind: 'keep' });
    expect(render()).toMatchObject({ directory: '/home/lvuser/practice', settings: { endpoint: { directory: '/home/lvuser/practice' } } });
    expect(props.onEndpointChosen).not.toHaveBeenCalled();
    bridge.saveRobotFileSettings.mockRejectedValueOnce(new Error('Push folder must be inside /home/systemcore'));
    expect(await render().saveDirectory('/elsewhere')).toBe(false);
    expect(render().error).toBe('Push folder must be inside /home/systemcore');
    expect(await render().saveDirectory('   ')).toBe(false);
  });
  it('reports the address the user saves or trusts', async () => {
    props.onEndpointChosen = vi.fn();
    await ready(); await render().chooseAnotherRobot();
    render().setHost('other.local');
    await render().saveSettings();
    expect(props.onEndpointChosen).toHaveBeenLastCalledWith({ target: 'roborio', host: 'other.local', port: 22, directory: DEFAULT_ROBOT_PATH_DIRECTORY });
    await render().probeRobot(); await render().confirmPairing();
    expect(props.onEndpointChosen).toHaveBeenLastCalledWith(connection.endpoint);
  });
  it('restores the saved robot type', async () => {
    const systemcore = { endpoint: { target: 'systemcore', host: 'robot.local', port: 22, directory: '/home/systemcore/bordeaux/paths' }, hostKeyFingerprint: 'SHA256:test' };
    bridge.getRobotFileConnection = vi.fn(async () => systemcore);
    expect(await ready()).toMatchObject({ target: 'systemcore', directory: '/home/systemcore/bordeaux/paths' });
  });
  it('saves edited settings without probing, trusting, preparing or transmitting', async () => {
    await ready(); await render().chooseAnotherRobot();
    render().setHost('other.local'); render().setPort('2222'); render().setDirectory('/home/lvuser/practice');
    await render().saveSettings();
    expect(bridge.saveRobotFileSettings).toHaveBeenCalledExactlyOnceWith({ target: 'roborio', host: 'other.local', port: 2222, directory: '/home/lvuser/practice' }, { kind: 'keep' });
    expect(render()).toMatchObject({ editing: false, connection: null, settings: { endpoint: { host: 'other.local', port: 2222 } } });
    for (const name of ['probeRobotFiles', 'trustRobotFiles', 'prepareRobotFiles', 'confirmRobotFiles']) expect(bridge[name]).not.toHaveBeenCalled();
  });
  it('restores unverified settings and waits for explicit connection before push', async () => {
    bridge.getRobotFileConnection.mockResolvedValueOnce({ endpoint: connection.endpoint });
    await ready(); await render().requestPush({ kind: 'paths', pathIds: ['A'] });
    expect(render()).toMatchObject({ phase: 'idle', connection: null, host: connection.endpoint.host });
    expect(bridge.probeRobotFiles).not.toHaveBeenCalled(); expect(bridge.prepareRobotFiles).not.toHaveBeenCalled();
  });
  it('keeps edit fields and error after local save fails', async () => {
    await ready(); await render().chooseAnotherRobot(); render().setHost('other.local');
    bridge.saveRobotFileSettings.mockRejectedValueOnce(new Error('disk full'));
    await render().saveSettings();
    expect(render()).toMatchObject({ phase: 'idle', editing: true, host: 'other.local', error: 'disk full' });
  });
  it('reuses the saved robot for repeated pushes and failed-upload retries', async () => {
    const c = await prepare();
    await c.confirmPush();
    await render().requestPush({ kind: 'paths', pathIds: ['A'] });
    expect(render().phase).toBe('review');
    bridge.confirmRobotFiles.mockRejectedValueOnce(new Error("Error invoking remote method 'robotFiles:confirm': RobotTransportError: Required robot directory /natinst is unavailable."));
    await render().confirmPush();
    expect(render().error).toBe('Required robot directory /natinst is unavailable.');
    await render().retry();
    expect(render().phase).toBe('review');
    expect(bridge.probeRobotFiles).not.toHaveBeenCalled();
    expect(bridge.trustRobotFiles).not.toHaveBeenCalled();
  });
  it('remembers the trusted SSH identity when editing the destination', async () => {
    await prepare();
    await render().chooseAnotherRobot();
    render().setDirectory('/home/lvuser/practice');
    const changed = { ...connection, endpoint: { ...connection.endpoint, directory: '/home/lvuser/practice' } };
    bridge.probeRobotFiles.mockResolvedValueOnce(changed);
    bridge.trustRobotFiles.mockResolvedValueOnce(changed);
    await render().probeRobot();
    expect(bridge.trustRobotFiles).toHaveBeenCalledExactlyOnceWith(connection.hostKeyFingerprint);
    expect(render().connection).toEqual(changed);
    expect(render().phase).toBe('review');
  });
  it('requires identity review if the saved robot presents a different SSH key', async () => {
    await prepare(); await render().chooseAnotherRobot();
    bridge.probeRobotFiles.mockResolvedValueOnce({ ...connection, hostKeyFingerprint: 'SHA256:different' });
    await render().probeRobot();
    expect(render().phase).toBe('identity');
    expect(bridge.trustRobotFiles).not.toHaveBeenCalled();
  });
  it('loads the saved endpoint without probing or transmitting', async () => {
    const c = await ready(); expect(c.connection).toEqual(connection); expect(c.directory).toBe(DEFAULT_ROBOT_PATH_DIRECTORY);
    expect(bridge.probeRobotFiles).not.toHaveBeenCalled(); expect(bridge.prepareRobotFiles).not.toHaveBeenCalled();
    expect(c.itemStatus('path', 'A')).toMatchObject({ label: 'Local' });
  });
  it('captures selected path IDs and project values before asynchronous preparation', async () => {
    const pending = deferred(); bridge.prepareRobotFiles.mockReturnValue(pending.promise);
    const c = await ready(); const selection = ['A']; const work = c.requestPush({ kind: 'paths', pathIds: selection });
    project.paths[0].name = 'Edited'; selection.push('B');
    await Promise.resolve(); pending.resolve(preview); await work;
    expect(bridge.prepareRobotFiles).toHaveBeenCalledWith({ paths: [{ id: 'A', name: 'Original' }], routines: [] }, ['A']);
    expect(render().phase).toBe('review'); expect(bridge.confirmRobotFiles).not.toHaveBeenCalled();
  });
  it('keeps confirmation locked until the upload promise settles', async () => {
    const pending = deferred(); bridge.confirmRobotFiles.mockReturnValue(pending.promise);
    const c = await prepare(); const work = c.confirmPush(); await c.confirmPush();
    await c.requestPush({ kind: 'paths', pathIds: ['B'] });
    expect(bridge.confirmRobotFiles).toHaveBeenCalledTimes(1); expect(bridge.prepareRobotFiles).toHaveBeenCalledTimes(1);
    pending.resolve({ state: 'transferred', files: preview.files }); await work;
    expect(render().phase).toBe('transferred');
  });
  it('invalidates reviewed files after catalog changes', async () => {
    await prepare(); props = { ...props, catalogKey: 'changed' }; render();
    expect(render().preview).toBeNull(); expect(bridge.cancelRobotFiles).toHaveBeenCalledWith('one');
  });
  it('leaves the connection alone when the project changes with no push captured', async () => {
    await ready(); props = { ...props, catalogKey: 'changed' }; render();
    expect(render()).toMatchObject({ phase: 'idle', error: '', connection });
    expect(bridge.cancelRobotFiles).not.toHaveBeenCalled();
  });
  it.each(['projectKey', 'catalogKey', 'bookmarkKey'])('retires a completed push before a %s change without a stale alert', async key => {
    await prepare(); await render().confirmPush();
    const result = render().result;
    expect(render()).toMatchObject({ phase: 'transferred', canRetry: false, preview: null });
    props = { ...props, [key]: 'changed' }; render();
    expect(render()).toMatchObject({ phase: 'transferred', error: '', connection, result });
    expect(bridge.cancelRobotFiles).not.toHaveBeenCalled();
    await render().retry();
    expect(bridge.prepareRobotFiles).toHaveBeenCalledTimes(1);
  });
  it('still applies a slow settings load after a project change with no push captured', async () => {
    const pending = deferred(); bridge.getRobotFileConnection.mockReturnValue(pending.promise);
    render(); props = { ...props, bookmarkKey: 'opened' }; render();
    pending.resolve(connection); await Promise.resolve(); await Promise.resolve();
    expect(render()).toMatchObject({ phase: 'idle', error: '', connection, host: 'robot.local' });
  });
  it('still invalidates a requested push when the project changes', async () => {
    bridge.getRobotFileConnection.mockResolvedValueOnce({ endpoint: connection.endpoint });
    await ready(); await render().requestPush({ kind: 'paths', pathIds: ['A'] });
    props = { ...props, projectKey: 'other' }; render();
    expect(render()).toMatchObject({ canRetry: false, error: 'The project changed. Choose Push again to review the current files.' });
  });
  it('surfaces failed preparation and supports a fresh retry', async () => {
    bridge.prepareRobotFiles.mockRejectedValueOnce(new Error('Path cannot be exported'));
    await prepare(); const c = render(); expect(c.phase).toBe('failed'); expect(c.error).toBe('Path cannot be exported');
    await c.retry(); expect(render().phase).toBe('review');
  });
  it('keeps upload busy after a cancellation request until RPC settles', async () => {
    const pending = deferred(); bridge.confirmRobotFiles.mockReturnValue(pending.promise);
    const c = await prepare(); const work = c.confirmPush(); await c.cancel();
    expect(render().busy).toBe(true); await c.requestPush({ kind: 'paths', pathIds: ['B'] });
    expect(bridge.prepareRobotFiles).toHaveBeenCalledTimes(1);
    pending.reject(new Error('Upload canceled')); await work;
    expect(render().phase).toBe('failed'); expect(render().error).toBe('Upload canceled');
  });
  it.each(['project'])('does not prepare unsupported %s delivery', async (kind) => {
    const c = await ready(); await c.requestPush({ kind });
    expect(render().phase).toBe('unsupported'); expect(bridge.prepareRobotFiles).not.toHaveBeenCalled();
  });
  it('captures one routine and retries that scope without widening to paths', async () => {
    const routinePreview = { ...preview, files: [{ ...preview.files[0], pathId: 'routine', fileName: 'Opening.bdr' }] };
    bridge.prepareRobotRoutine = vi.fn(async () => routinePreview);
    const c = await ready(); await c.requestPush({ kind: 'routine', routineId: 'routine' });
    expect(bridge.prepareRobotRoutine).toHaveBeenCalledWith(project, 'routine');
    expect(bridge.prepareRobotFiles).not.toHaveBeenCalled();
    expect(render()).toMatchObject({ phase: 'review', preview: { linked: [] } });
    bridge.confirmRobotFiles.mockRejectedValueOnce(new Error('readback failed'));
    await render().confirmPush();
    project.paths[0].name = 'New source edit';
    await render().retry();
    expect(bridge.prepareRobotRoutine.mock.calls[1][1]).toBe('routine');
    expect(bridge.prepareRobotFiles).not.toHaveBeenCalled();
    await render().includeLinked('one');
    expect(bridge.prepareRobotRoutine).toHaveBeenCalledTimes(2);
    expect(bridge.cancelRobotFiles).toHaveBeenCalledWith('one');
    expect(render().phase).toBe('review');
  });
  it('continues pending selection when the saved connection arrives late', async () => {
    const pending = deferred(); bridge.getRobotFileConnection.mockReturnValue(pending.promise);
    const c = render(); await c.requestPush({ kind: 'paths', pathIds: ['A'] });
    pending.resolve(connection); await Promise.resolve(); await Promise.resolve();
    expect(bridge.prepareRobotFiles).toHaveBeenCalledOnce(); expect(render().phase).toBe('review');
  });
});

describe('linked paths outside a push', () => {
  // A and B share a point; C is endpoint-linked to B and still being drawn; D stands alone.
  const linkedProject = () => ({ paths: [
    { id: 'A', name: 'Amp score', waypoints: [{ positionLink: 'g1' }, {}] },
    { id: 'B', name: 'Source 2', waypoints: [{}, { positionLink: 'g1' }] },
    { id: 'C', name: 'Trench', waypoints: [{}] },
    { id: 'D', name: 'Solo', waypoints: [{}, {}] },
  ], pathLinks: [{ fromPathId: 'C', toPathId: 'B' }, { fromPathId: 'gone', toPathId: 'A' }], routines: [] });
  const B = { id: 'B', name: 'Source 2', pushable: true }, C = { id: 'C', name: 'Trench', pushable: false };
  // Mirrors main's refusal of a path the captured project no longer has.
  const prepared = (count = { value: 0 }) => async (source, ids) => {
    if (ids.some((id) => !source.paths.some((path) => path.id === id))) throw new Error('A selected path is missing or ambiguous.');
    return { operationId: 'op' + (++count.value), connection, files: ids.map((id) => ({ pathId: id, name: id, fileName: id + '.bdx', size: 1, sha256: 'x' })) };
  };
  const review = async (pathIds = ['A']) => { const c = await ready(); await c.requestPush({ kind: 'paths', pathIds }); return render(); };
  beforeEach(() => { project = linkedProject(); bridge.prepareRobotFiles.mockImplementation(prepared()); });

  it('lists the transitive endpoint and shared closure outside the selection in project order', () => {
    expect(linkedOutside(project, ['A'])).toEqual([B, C]);
    expect(linkedOutside(project, ['C', 'A'])).toEqual([B]);
    expect(linkedOutside(project, ['D'])).toEqual([]);
    expect(linkedOutside({ paths: [{ id: 'X' }, { id: 'Y', name: 'Y' }], pathLinks: [{ fromPathId: 'Y', toPathId: 'X' }] }, ['Y'])).toEqual([{ id: 'X', name: undefined, pushable: false }]);
    expect(MAX_PUSH_PATHS).toBe(64);
  });
  it('publishes the note with its review and keeps it renderer-only', async () => {
    const c = await review();
    expect(c).toMatchObject({ phase: 'review', preview: { operationId: 'op1', linked: [B, C] } });
    expect(bridge.prepareRobotFiles).toHaveBeenCalledExactlyOnceWith(expect.anything(), ['A']);
    await c.confirmPush();
    expect(bridge.confirmRobotFiles).toHaveBeenCalledExactlyOnceWith('op1');
  });
  it('publishes the note after delayed settings and after trusting another robot', async () => {
    const pending = deferred(); bridge.getRobotFileConnection.mockReturnValue(pending.promise);
    await render().requestPush({ kind: 'paths', pathIds: ['A'] });
    pending.resolve(connection); await new Promise((settle) => setTimeout(settle, 0));
    expect(render()).toMatchObject({ phase: 'review', preview: { linked: [B, C] } });
    await render().chooseAnotherRobot();
    expect(render().preview).toBeNull();
    await render().probeRobot();
    expect(render()).toMatchObject({ phase: 'review', preview: { operationId: 'op2', linked: [B, C] } });
  });
  it('includes linked pushable paths from the captured project, even after the source changed, then reviews again', async () => {
    const selection = ['A'];
    const c = await ready(); await c.requestPush({ kind: 'paths', pathIds: selection });
    const captured = bridge.prepareRobotFiles.mock.calls[0][0];
    render().close();
    project = { ...project, paths: project.paths.filter((path) => path.id !== 'B').map((path) => ({ ...path, name: 'Edited' })) };
    render().openConnection();
    await render().includeLinked('op1');
    expect(bridge.cancelRobotFiles).toHaveBeenCalledExactlyOnceWith('op1');
    expect(bridge.prepareRobotFiles).toHaveBeenLastCalledWith(captured, ['A', 'B']);
    expect(bridge.prepareRobotFiles.mock.calls[1][0]).toBe(captured);
    expect(render()).toMatchObject({ phase: 'review', preview: { operationId: 'op2', linked: [C] } });
    expect(selection).toEqual(['A']);
    expect(bridge.confirmRobotFiles).not.toHaveBeenCalled();
    await render().confirmPush();
    expect(bridge.confirmRobotFiles).toHaveBeenCalledExactlyOnceWith('op2');
  });
  it('ignores a duplicate, stale or cancelled Include', async () => {
    const c = await review();
    await c.includeLinked('stale');
    expect(render()).toMatchObject({ phase: 'review', preview: { operationId: 'op1' } });
    const first = c.includeLinked('op1'); const second = c.includeLinked('op1'); await Promise.all([first, second]);
    expect(bridge.prepareRobotFiles).toHaveBeenCalledTimes(2); expect(bridge.cancelRobotFiles).toHaveBeenCalledTimes(1);
    await render().cancel();
    expect(render().phase).toBe('cancelled');
    await c.includeLinked('op2');
    expect(bridge.prepareRobotFiles).toHaveBeenCalledTimes(2);
  });
  it.each(['resolve', 'reject'])('drops an Include whose discard settles (%s) after invalidation', async (outcome) => {
    const c = await review();
    const pending = deferred(); bridge.cancelRobotFiles.mockReturnValueOnce(pending.promise);
    const work = c.includeLinked('op1');
    expect(render().phase).toBe('preparing');
    props = { ...props, projectKey: 'other' }; render();
    if (outcome === 'resolve') pending.resolve({ canceled: true }); else pending.reject(new Error('late discard'));
    await work;
    expect(bridge.prepareRobotFiles).toHaveBeenCalledTimes(1);
    expect(render()).toMatchObject({ phase: 'idle', preview: null, canRetry: false, error: 'The project changed. Choose Push again to review the current files.' });
  });
  it.each(['resolve', 'reject'])('drops a public push whose discard settles (%s) after invalidation', async (outcome) => {
    const c = await review();
    const pending = deferred(); bridge.cancelRobotFiles.mockReturnValueOnce(pending.promise);
    const work = c.requestPush({ kind: 'paths', pathIds: ['D'] });
    props = { ...props, bookmarkKey: 'other' }; render();
    if (outcome === 'resolve') pending.resolve({ canceled: true }); else pending.reject(new Error('late discard'));
    await work;
    expect(bridge.prepareRobotFiles).toHaveBeenCalledTimes(1);
    expect(render()).toMatchObject({ phase: 'idle', error: 'The project changed. Choose Push again to review the current files.' });
  });
  it('refuses more than 64 paths before discarding the valid review, and allows exactly 64', async () => {
    const many = (count) => ({ paths: Array.from({ length: count }, (_, index) => ({ id: 'P' + index, name: 'P' + index,
      waypoints: index >= count - 2 ? [{}, { positionLink: 'end' }] : [{}, {}] })), routines: [] });
    project = many(65);
    let c = await review(project.paths.slice(0, 64).map((path) => path.id));
    await c.includeLinked('op1');
    expect(render()).toMatchObject({ phase: 'review', preview: { operationId: 'op1' }, error: 'Push sends at most 64 paths at once. Including these would make 65.' });
    expect(bridge.cancelRobotFiles).not.toHaveBeenCalled(); expect(bridge.prepareRobotFiles).toHaveBeenCalledTimes(1);
    hooks.values = []; hooks.effects = [];
    project = many(64);
    c = await review(project.paths.slice(0, 63).map((path) => path.id));
    await c.includeLinked(c.preview.operationId);
    expect(bridge.prepareRobotFiles.mock.lastCall[1]).toHaveLength(64);
    expect(render().phase).toBe('review');
  });
  it('keeps the widened IDs for a fresh Retry after main refuses, and never drops a deleted path', async () => {
    const c = await review();
    bridge.prepareRobotFiles.mockRejectedValueOnce(new Error('Two paths would write the same robot file name.'));
    await c.includeLinked('op1');
    expect(render()).toMatchObject({ phase: 'failed', preview: null, canRetry: true, error: 'Two paths would write the same robot file name.' });
    const captured = bridge.prepareRobotFiles.mock.calls[0][0];
    project = { ...project, paths: project.paths.filter((path) => path.id !== 'B') };
    await render().retry();
    expect(bridge.prepareRobotFiles.mock.lastCall[0]).not.toBe(captured);
    expect(bridge.prepareRobotFiles.mock.lastCall[1]).toEqual(['A', 'B']);
    expect(render()).toMatchObject({ phase: 'failed', error: 'A selected path is missing or ambiguous.' });
    project = linkedProject();
    await render().retry();
    expect(render()).toMatchObject({ phase: 'review', preview: { linked: [C] } });
    expect(bridge.prepareRobotFiles.mock.lastCall[1]).toEqual(['A', 'B']);
  });
});

describe('shipping robot delivery selection', () => {
  it('routes desktop file-transfer capabilities through the supported controller', async () => {
    bridge.robotDeliveryCapabilities = { fileTransfer: true, pathPush: true, routinePush: false };
    render(useRobotPushController); await Promise.resolve();
    const controller = render(useRobotPushController);
    expect(controller.fileTransfer).toBe(true);
    await controller.requestPush({ kind: 'paths', pathIds: ['A'] });
    expect(bridge.prepareRobotFiles).toHaveBeenCalledOnce();
    expect(render(useRobotPushController).phase).toBe('review');
  });
  it('offers a local fallback without calling legacy transport APIs', () => {
    bridge.robotDeliveryCapabilities = { fileTransfer: false, pathPush: true };
    bridge.getRobotPairing = vi.fn(); bridge.prepareRobotPush = vi.fn();
    const controller = render(useRobotPushController);
    controller.requestPush({ kind: 'paths', pathIds: ['A'] });
    const unavailable = render(useRobotPushController);
    expect(unavailable.open).toBe(true);
    expect(unavailable.deliveryAvailable).toBe(false);
    expect(unavailable.unavailable.pathId).toBe('A');
    expect(unavailable.unavailable.reason).toContain('Export the path locally');
    expect(bridge.getRobotPairing).not.toHaveBeenCalled();
    expect(bridge.prepareRobotPush).not.toHaveBeenCalled();
    expect(bridge.prepareRobotFiles).not.toHaveBeenCalled();
  });
});
describe('robot details in a push', () => {
  it('includes the robot file unless the robot is known to hold it, lets the user leave it out, and remembers a verified push', async () => {
    const { createDemoProject } = await import('../src/core/project/defaults');
    const { selectedRobotFile } = await import('../src/renderer/lib/robotFileMemory');
    project = createDemoProject();
    const pathId = project.paths[0].id, file = selectedRobotFile(project);
    const files = (included) => [{ pathId, name: 'P', fileName: 'P.bdx', size: 64, sha256: 'abc' },
      ...(included ? [{ pathId: 'robot:robot', name: 'Robot', fileName: file.fileName, size: file.size, sha256: file.sha256 }] : [])];
    bridge.prepareRobotFiles = vi.fn(async (_project, _ids, options) => ({ operationId: 'op' + bridge.prepareRobotFiles.mock.calls.length, connection, files: files(options?.robotFile) }));
    bridge.confirmRobotFiles = vi.fn(async () => ({ state: 'transferred', files: files(true), directory: connection.endpoint.directory }));
    const c = await ready(); await c.requestPush({ kind: 'paths', pathIds: [pathId] });
    expect(bridge.prepareRobotFiles.mock.calls[0][2]).toEqual({ robotFile: true });
    expect(render().preview.robotFile).toMatchObject({ fileName: 'Robot.robot', name: 'Robot', status: 'unknown', included: true });
    await render().includeRobotFile('stale', false);
    await render().includeRobotFile('op1', true);
    expect(bridge.prepareRobotFiles).toHaveBeenCalledTimes(1);
    await render().includeRobotFile('op1', false);
    expect(bridge.cancelRobotFiles).toHaveBeenCalledExactlyOnceWith('op1');
    expect(bridge.prepareRobotFiles.mock.calls[1]).toEqual([bridge.prepareRobotFiles.mock.calls[0][0], [pathId], { robotFile: false }]);
    expect(render()).toMatchObject({ phase: 'review', preview: { operationId: 'op2', robotFile: { included: false } } });
    expect(render().preview.files.map((item) => item.fileName)).toEqual(['P.bdx']);
    await render().includeRobotFile('op2', true);
    expect(render().preview.files.map((item) => item.fileName)).toEqual(['P.bdx', 'Robot.robot']);
    await render().confirmPush();
    expect(bridge.confirmRobotFiles).toHaveBeenCalledExactlyOnceWith('op3');
    // The robot now holds exactly these bytes, so the next push leaves them out until they change.
    await render().requestPush({ kind: 'paths', pathIds: [pathId] });
    expect(bridge.prepareRobotFiles.mock.calls.at(-1)[2]).toEqual({ robotFile: false });
    expect(render().preview.robotFile).toMatchObject({ status: 'same', included: false });
    render().close();
    project = { ...project, robot: { ...project.robot, w: project.robot.w + 0.01 } };
    await render().requestPush({ kind: 'paths', pathIds: [pathId] });
    expect(bridge.prepareRobotFiles.mock.calls.at(-1)[2]).toEqual({ robotFile: true });
    expect(render().preview.robotFile).toMatchObject({ status: 'changed', included: true });
  });
  it('keeps the choice about the robot details when preparing again after a failure', async () => {
    const { createDemoProject } = await import('../src/core/project/defaults');
    project = createDemoProject();
    const pathId = project.paths[0].id;
    const c = await ready(); await c.requestPush({ kind: 'paths', pathIds: [pathId] });
    bridge.prepareRobotFiles.mockRejectedValueOnce(new Error('Robot unreachable'));
    const { operationId, robotFile: { included } } = render().preview;
    await render().includeRobotFile(operationId, !included);
    expect(render()).toMatchObject({ phase: 'failed', canRetry: true });
    await render().retry();
    expect(render().phase).toBe('review');
    expect(bridge.prepareRobotFiles.mock.calls.at(-1)[2]).toEqual({ robotFile: !included });
    render().close();
    await render().requestPush({ kind: 'paths', pathIds: [pathId] });
    expect(bridge.prepareRobotFiles.mock.calls.at(-1)[2]).toEqual({ robotFile: included });
  });
  it('opens the connection instead of the last push receipt, and keeps a waiting review', async () => {
    await prepare();
    render().close(); render().openConnection();
    expect(render()).toMatchObject({ open: true, phase: 'review', preview });
    await render().confirmPush();
    expect(render().phase).toBe('transferred');
    render().close(); render().openConnection();
    expect(render()).toMatchObject({ open: true, phase: 'idle', result: null, connection });
  });

  it('forgets what the robot held under the robot file after a push that included it failed', async () => {
    const { createDemoProject } = await import('../src/core/project/defaults');
    const { selectedRobotFile } = await import('../src/renderer/lib/robotFileMemory');
    project = createDemoProject();
    const pathId = project.paths[0].id;
    const files = (included) => { const file = selectedRobotFile(project); return [{ pathId, name: 'P', fileName: 'P.bdx', size: 64, sha256: 'abc' },
      ...(included ? [{ pathId: 'robot:robot', name: 'Robot', fileName: file.fileName, size: file.size, sha256: file.sha256 }] : [])]; };
    bridge.prepareRobotFiles = vi.fn(async (_project, _ids, options) => ({ operationId: 'op' + bridge.prepareRobotFiles.mock.calls.length, connection, files: files(options?.robotFile) }));
    bridge.confirmRobotFiles = vi.fn(async () => ({ state: 'transferred', files: files(true), directory: connection.endpoint.directory }));
    const c = await ready(); await c.requestPush({ kind: 'paths', pathIds: [pathId] });
    await render().confirmPush();
    const pushed = project;
    // Changed details go out, and the transfer fails part way: the robot may now hold either file.
    project = { ...project, robot: { ...project.robot, w: project.robot.w + 0.01 } };
    await render().requestPush({ kind: 'paths', pathIds: [pathId] });
    expect(render().preview.robotFile).toMatchObject({ status: 'changed', included: true });
    bridge.confirmRobotFiles.mockRejectedValueOnce(new Error('Read-back of Robot.robot failed.'));
    await render().confirmPush();
    expect(render().phase).toBe('failed');
    // Back to the details of the verified push: not called the same, so the next Push sends them.
    render().close();
    project = pushed;
    await render().requestPush({ kind: 'paths', pathIds: [pathId] });
    expect(render().preview.robotFile).toMatchObject({ status: 'unknown', included: true });
  });

  it('never sends a robot file whose name another robot of the project also uses, and ignores a request to include it', async () => {
    const { createDemoProject } = await import('../src/core/project/defaults');
    const { prepareProjectFile } = await import('../src/core/project/fileFormat');
    const { addRobot, renameRobot, selectRobot, setRobotConnection } = await import('../src/core/project/robots');
    const base = setRobotConnection(prepareProjectFile(createDemoProject()), connection.endpoint);
    project = selectRobot(addRobot(renameRobot(base, 'robot', 'Comp bot'), 'Comp-bot'), 'robot');
    bridge.prepareRobotFiles = vi.fn(async () => ({ operationId: 'op' + bridge.prepareRobotFiles.mock.calls.length, connection, files: [{ pathId: project.paths[0].id, name: 'P', fileName: 'P.bdx', size: 64, sha256: 'abc' }] }));
    const c = await ready(); await c.requestPush({ kind: 'paths', pathIds: [project.paths[0].id] });
    expect(bridge.prepareRobotFiles.mock.calls[0][2]).toEqual({ robotFile: false });
    expect(render().preview.robotFile).toMatchObject({ fileName: 'Comp-bot.robot', included: false, conflict: expect.stringContaining('“Comp bot” and “Comp-bot”') });
    await render().includeRobotFile('op1', true);
    expect(bridge.prepareRobotFiles).toHaveBeenCalledTimes(1);
  });
});

describe('what this session knows a robot holds', () => {
  it('belongs to the verified host key as well as the address, and a missing read forgets it', async () => {
    const { forgetRobotFile, rememberRobotFile, robotFileStatus } = await import('../src/renderer/lib/robotFileMemory');
    const file = { fileName: 'Memory-bot.robot', sha256: 'aa' };
    rememberRobotFile(connection, file.fileName, 'aa');
    expect(robotFileStatus(connection, file)).toBe('same');
    expect(robotFileStatus({ ...connection, endpoint: { ...connection.endpoint, directory: connection.endpoint.directory + '/' } }, file)).toBe('same');
    expect(robotFileStatus({ ...connection, hostKeyFingerprint: 'SHA256:other' }, file)).toBe('unknown');
    forgetRobotFile(connection, file.fileName);
    expect(robotFileStatus(connection, file)).toBe('unknown');
  });
});
