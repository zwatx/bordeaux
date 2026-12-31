import fs from 'node:fs';
import vm from 'node:vm';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { createDemoProject } from '../src/core/project/defaults';
import { RobotPage } from '../src/renderer/components/RobotPage';
import { deployTargetEndpoint } from '../src/renderer/lib/systemcoreDeployTarget';

const practice = { target: 'systemcore', host: 'practice.local', port: 22, directory: '/home/systemcore/paths' };
const match = { ...practice, host: 'match.local' };

function appEffects() {
  const app = fs.readFileSync('src/renderer/app/App.jsx', 'utf8');
  const source = app.slice(app.indexOf('    const listed = Boolean(project.robots'), app.indexOf('    const addTargetMid'));
  let cursor = 0, effects = [];
  const slots = [];
  const changed = (previous, deps) => !previous || deps.some((value, i) => value !== previous.deps[i]);
  const update = vi.fn(async () => null);
  const sandbox = {
    deployTargetEndpoint, SERVED_BY_ROBOT: false, projectKey: 1, savedEndpoint: null, project: { robots: [{}] },
    robots: [{ selected: true, connection: practice }],
    sessionContext: { current: { windowEpoch: 'w', documentSessionId: 'a', targetGeneration: 1 } },
    robotProjectState: { status: 'ready', bookmarkId: 'link', operation: null },
    pushController: { busy: false, pairing: { endpoint: match }, useEndpoint: vi.fn(async () => true) },
    window: { bordeauxAPI: { syncSystemcoreDeployTarget: update } },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
    useState(initial) {
      const i = cursor++;
      slots[i] ??= { value: initial };
      return [slots[i].value, value => { slots[i].value = value; }];
    },
    useMemo(factory, deps) {
      const i = cursor++;
      if (changed(slots[i], deps)) slots[i] = { deps, value: factory() };
      return slots[i].value;
    },
    useEffect(effect, deps) {
      const i = cursor++;
      if (changed(slots[i], deps)) effects.push(() => {
        slots[i]?.cleanup?.();
        slots[i] = { deps, cleanup: effect() };
      });
    },
  };
  const render = vm.runInNewContext(`(() => { ${source}\nreturn deployTarget; })`, sandbox);
  return { sandbox, update, render: () => { cursor = 0; effects = []; const value = render(); effects.forEach(effect => effect()); return value; } };
}

it('reads while an endpoint request is pending, and ignores a superseded completion', async () => {
  const { sandbox: s, update, render } = appEffects();
  let finishPractice, finishMatch;
  s.pushController.useEndpoint
    .mockReturnValueOnce(new Promise(resolve => { finishPractice = resolve; }))
    .mockReturnValueOnce(new Promise(resolve => { finishMatch = resolve; }));
  render();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, null);
  s.robots[0].connection = match;
  s.pushController.pairing = { endpoint: practice };
  render();
  expect(s.pushController.useEndpoint.mock.calls).toEqual([[practice], [match]]);
  s.pushController.pairing = { endpoint: match };
  render();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, null);
  finishMatch(true);
  await new Promise(setImmediate);
  render();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, match);
  finishPractice(true);
  await new Promise(setImmediate);
  render();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, match);
});

it('requires the applied selection, target, address and an idle connection', () => {
  const key = {};
  expect(deployTargetEndpoint(false, key, key, practice, practice)).toBe(practice);
  expect(deployTargetEndpoint(false, key, {}, practice, practice)).toBeNull();
  expect(deployTargetEndpoint(true, key, key, practice, practice)).toBeNull();
  expect(deployTargetEndpoint(false, key, key, undefined, practice)).toBeNull();
  expect(deployTargetEndpoint(false, key, key, practice, undefined)).toBeNull();
  expect(deployTargetEndpoint(false, key, key, practice, match)).toBeNull();
  expect(deployTargetEndpoint(false, key, key, practice, { ...practice, target: 'roborio' })).toBeNull();
  const roborio = { ...practice, target: 'roborio' };
  expect(deployTargetEndpoint(false, key, key, roborio, roborio)).toBeNull();
  const blank = { ...practice, host: '' };
  expect(deployTargetEndpoint(false, key, key, blank, blank)).toBeNull();
});

it('waits for a robot code refresh to finish, then retries the same target', () => {
  const { sandbox: s, update, render } = appEffects();
  s.pushController.pairing = { endpoint: practice };
  render();
  render();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, practice);
  s.robotProjectState.operation = 'refresh';
  render();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, null);
  s.robotProjectState.operation = null;
  render();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, practice);
});

it('reapplies an identical endpoint key for a new project before syncing', () => {
  const { sandbox: s, update, render } = appEffects();
  s.pushController.pairing = { endpoint: practice };
  render();
  render();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, practice);
  s.projectKey++;
  s.sessionContext.current = { ...s.sessionContext.current, documentSessionId: 'b' };
  render();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, null);
  render();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, practice);
});

it('keeps the SystemCore web host out of the desktop deploy workflow', () => {
  const { sandbox: s, update, render } = appEffects();
  s.SERVED_BY_ROBOT = true;
  render();
  expect(s.pushController.useEndpoint).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it('compares equivalent IPv6 spellings and shows both the real target and any problem', () => {
  const robot = createDemoProject().robot;
  const connection = { pairing: { endpoint: { ...practice, host: 'FE80:0:0:0::1' } } };
  const robots = [{ id: "robot", name: "Robot", selected: true, robot }];
  const markup = deployTarget => renderToStaticMarkup(React.createElement(RobotPage, { robot, robots, connection, deployTarget }));
  expect(markup({ target: '[fe80::1]', file: 'systemcore.local.ini' })).toContain('LabVIEW deploys to [fe80::1]</span>');
  expect(markup({ target: '[fe80::2]', file: 'systemcore.local.ini', problem: 'Couldn’t update systemcore.local.ini.' }))
    .toMatch(/LabVIEW deploys to \[fe80::2\], not this robot<\/span>.*Couldn’t update systemcore.local.ini.<\/span>/);
  const onlyProblem = markup({ problem: 'Couldn’t read systemcore.local.ini.' });
  expect(onlyProblem).toContain('Couldn’t read systemcore.local.ini.</span>');
  expect(onlyProblem).not.toContain('LabVIEW deploys to');
});

it('never syncs after a refused switch', async () => {
  const { sandbox: s, update, render } = appEffects();
  s.pushController.useEndpoint.mockResolvedValue(false);
  // Only the port differs, so the active host already matches the selected robot's.
  s.pushController.pairing = { endpoint: { ...practice, port: 2222 } };
  render();
  await new Promise(setImmediate);
  render();
  expect(s.pushController.useEndpoint).toHaveBeenCalledOnce();
  expect(update.mock.calls.every(([, endpoint]) => endpoint === null)).toBe(true);
});

it('follows an address saved again after a refused switch', async () => {
  const { sandbox: s, update, render } = appEffects();
  s.pushController.useEndpoint.mockResolvedValue(false);
  render();
  await new Promise(setImmediate);
  s.pushController.pairing = { endpoint: practice };
  render();
  expect(update.mock.calls.every(([, endpoint]) => endpoint === null)).toBe(true);
  s.savedEndpoint = { projectKey: 1, endpoint: practice };
  render();
  render();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, practice);
});

it('follows the address saved in a project without a robot list, and never another project’s', () => {
  const { sandbox: s, update, render } = appEffects();
  s.project = {};
  s.robots[0].connection = undefined;
  s.pushController.pairing = { endpoint: practice };
  render();
  render();
  // Opening the project says nothing about which robot the current connection belongs to.
  expect(update.mock.calls.every(([, endpoint]) => endpoint === null)).toBe(true);
  s.savedEndpoint = { projectKey: 1, endpoint: practice };
  render();
  render();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, practice);
  expect(s.pushController.useEndpoint).not.toHaveBeenCalled();
  s.projectKey = 2;
  s.sessionContext.current = { ...s.sessionContext.current, documentSessionId: 'b' };
  update.mockClear();
  render();
  render();
  expect(update.mock.calls.map(([, endpoint]) => endpoint)).toEqual([null]);
});

it('applies the selected robot again when two robots share an address', () => {
  const { sandbox: s, update, render } = appEffects();
  s.pushController.pairing = { endpoint: practice };
  s.project = { robots: [{}, {}], activeRobotId: 'a' };
  render();
  render();
  const calls = update.mock.calls.length;
  s.project = { ...s.project, activeRobotId: 'b' };
  render();
  render();
  expect(update.mock.calls.length).toBeGreaterThan(calls);
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, practice);
});

it('clears the deploy line when robot code is unlinked', async () => {
  const { sandbox: s, update, render } = appEffects();
  update.mockResolvedValue({ target: 'practice.local' });
  render();
  await Promise.resolve();
  expect(render()).toEqual({ target: 'practice.local' });
  s.robotProjectState.status = 'unlinked';
  render();
  expect(render()).toBeNull();
});

it('does not write again when saving replaces the session context with an equal one', () => {
  const { sandbox: s, update, render } = appEffects();
  s.pushController.pairing = { endpoint: practice };
  render();
  render();
  const calls = update.mock.calls.length;
  s.sessionContext.current = { ...s.sessionContext.current };
  render();
  expect(update).toHaveBeenCalledTimes(calls);
});

it.each(['stale', 'error'])('keeps following the selected robot when the command list is %s', (status) => {
  const { sandbox: s, update, render } = appEffects();
  s.pushController.pairing = { endpoint: practice };
  s.robotProjectState.status = status;
  render();
  render();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, practice);
});

it('waits for a ready link and sends the current project session context', () => {
  const { sandbox: s, update, render } = appEffects();
  const context = s.sessionContext.current;
  s.pushController.pairing = { endpoint: practice };
  s.sessionContext.current = null;
  render();
  expect(update).not.toHaveBeenCalled();
  s.sessionContext.current = context;
  s.robotProjectState.status = 'unlinked';
  render();
  expect(update).not.toHaveBeenCalled();
  s.robotProjectState.status = 'ready';
  render();
  expect(update).toHaveBeenLastCalledWith(context, practice);
});

it('does not switch endpoints while the robot connection is busy', () => {
  const { sandbox: s, update, render } = appEffects();
  s.pushController.busy = true;
  render();
  expect(s.pushController.useEndpoint).not.toHaveBeenCalled();
  expect(update).toHaveBeenLastCalledWith(s.sessionContext.current, null);
  s.pushController.busy = false;
  render();
  expect(s.pushController.useEndpoint).toHaveBeenCalledWith(practice);
});

it('discards the previous project’s deploy status when its reply arrives late', async () => {
  const { sandbox: s, update, render } = appEffects();
  let reply;
  update.mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
  render();
  s.projectKey++;
  s.sessionContext.current = { ...s.sessionContext.current, documentSessionId: 'b' };
  update.mockResolvedValue({ target: 'new.local' });
  render();
  await Promise.resolve();
  expect(render()).toEqual({ target: 'new.local' });
  reply({ target: 'old.local' });
  await Promise.resolve();
  expect(render()).toEqual({ target: 'new.local' });
});

it('skips deploy status on hosts without the desktop IPC', () => {
  const { sandbox: s, render } = appEffects();
  delete s.window.bordeauxAPI.syncSystemcoreDeployTarget;
  expect(render).not.toThrow();
});
