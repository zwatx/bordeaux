// Drives the built app with native input to aim a whole path at a point: pick it on the field, move it, add and split
// waypoints, reopen, undo and turn it off. Launched by verify-look-at-ui.mjs after npm run build.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const { worldToFieldImage } = require('../dist-electron/core/field/imageCalibration.js');
const { REBUILT_2026_FIELD } = require('../dist-electron/core/field/rebuilt2026.js');
const { buildWaypoints } = require('../dist-electron/core/project/defaults.js');
const output = process.env.BORDEAUX_LOOK_AT_UI_OUTPUT;
app.setPath('userData', path.join(output, 'user-data'));
app.commandLine.appendSwitch('force-device-scale-factor', '1');
const mod = process.platform === 'darwin' ? 'meta' : 'control';
const bounds = REBUILT_2026_FIELD.landmarks.find((item) => item.id === 'blue-hub').bounds;
const HUB = { x: (bounds.xMin + bounds.xMax) / 2, y: (bounds.yMin + bounds.yMax) / 2 };
let win, saved, saves = 0;
const errors = [];
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const evaluate = (fn, ...args) => win.webContents.executeJavaScript(`(${fn.toString()})(...${JSON.stringify(args)})`, true);
async function wait(fn, label) { for (let i = 0; i < 200; i++) { if (await fn()) return; await delay(75); } throw Error('Timed out: ' + label); }
const send = (type, point, extra = {}) => win.webContents.sendInputEvent({ type, button: 'left', clickCount: 1, modifiers: [], ...point, ...extra });
async function press(point, modifiers = []) {
  send('mouseMove', point, { button: undefined }); send('mouseDown', point, { modifiers }); await delay(60); send('mouseUp', point, { modifiers }); await delay(250);
}
async function click(selector, text) {
  let point;
  await wait(async () => {
    point = await evaluate((selector, text) => {
      const item = [...document.querySelectorAll(selector)].find((el) => !text || el.textContent.trim() === text);
      if (!item || item.disabled || item.closest('[inert]')) return null;
      item.scrollIntoView({ block: 'nearest' });
      const r = item.getBoundingClientRect(), x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
      return item.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    }, selector, text);
    return Boolean(point);
  }, 'available control: ' + selector + ' ' + (text || ''));
  await press(point);
}
async function key(keyCode, modifiers = []) {
  for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode, modifiers });
  await delay(200);
}
const undo = () => key('z', [mod]);
/** Client position of a field point in meters. */
const at = (point) => evaluate((image) => {
  const svg = document.querySelector('.fieldsvg'), { x, y } = new DOMPoint(image.x, image.y).matrixTransform(svg.getScreenCTM());
  return { x: Math.round(x), y: Math.round(y) };
}, worldToFieldImage(point));
const pressField = async (point, modifiers) => press(await at(point), modifiers);
async function dragField(from, to) {
  const a = await at(from), b = await at(to);
  send('mouseMove', a, { button: undefined }); send('mouseDown', a); await delay(80);
  for (let step = 1; step <= 8; step += 1) { send('mouseMove', { x: Math.round(a.x + (b.x - a.x) * step / 8), y: Math.round(a.y + (b.y - a.y) * step / 8) }); await delay(40); }
  send('mouseUp', b); await delay(300);
}
async function snapshot(name) { await fs.writeFile(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG()); }
const planned = () => wait(() => evaluate(() => document.querySelector('.fieldcol')?.dataset.planningReady === 'true'), 'planned path');
async function project() {
  const before = saves;
  await click('.project-chip'); await click('[data-action="save"]');
  await wait(() => saves > before, 'save');
  return saved.paths[0];
}
const aims = (doc) => doc.waypoints.slice(0, -1).map((waypoint) => waypoint.segmentHeadingMode === 'lookAt' ? waypoint.segmentLookAt : waypoint.segmentHeadingMode ?? null);
const near = (a, b, tolerance = 0.03) => a && typeof a === 'object' && Math.hypot(a.x - b.x, a.y - b.y) <= tolerance;
const facing = () => evaluate(() => document.querySelector('#band-path-facing')?.textContent.trim());
const mark = () => evaluate(() => Boolean(document.querySelector('[data-role="aim"]')));
const has = (text) => evaluate((text) => document.body.textContent.includes(text), text);
async function chooseFacing(label) { await click('#band-path-facing'); await click('[role="option"]', label); }

ipcMain.handle('branches:restore', () => ({ project: saved }));
ipcMain.handle('branches:catalog', () => ({ catalog: { projectName: 'Fixture', commands: [], warnings: [] }, bookmarkId: 'fixture' }));
ipcMain.handle('branches:save', (_event, next) => { saved = next; saves += 1; return { saved: true }; });

app.whenReady().then(async () => {
  try {
    const corpus = JSON.parse(await fs.readFile('benchmarks/planner-corpus/v3/corpus.bordeaux.json', 'utf8'));
    const first = structuredClone(corpus.paths.find((item) => item.id === 'corpus-neutral-stop'));
    Object.assign(first, { name: 'Shoot on the move', headingMode: 'targets', driveBackward: false, markers: [], ranges: [], targets: [{ f: 0.5, deg: 45 }],
      waypoints: buildWaypoints([
        { x: HUB.x + 1.7, y: HUB.y + 2.9, theta: 0, stop: true },
        { x: HUB.x + 2.7, y: HUB.y + 1, theta: -90 },
        { x: HUB.x + 2, y: HUB.y - 1.4, theta: -90, stop: true },
      ]) });
    saved = { ...corpus, paths: [first], pathLinks: [], routines: [], editor: { activePathId: first.id } };
    win = new BrowserWindow({ show: true, width: 1440, height: 900, useContentSize: true, webPreferences: { preload: path.join(__dirname, 'verify-command-branches-ui-preload.cjs'), sandbox: false, contextIsolation: true, backgroundThrottling: false } });
    win.webContents.on('console-message', (details) => { if (details.level === 'error' && !details.message.startsWith("Loading the font 'data:")) errors.push(details.message); });
    const load = async () => {
      await win.loadFile(path.resolve('dist-renderer/index.html'));
      app.focus({ steal: true }); win.focus(); win.webContents.focus();
      await wait(() => evaluate(() => document.querySelectorAll('.pt-wp').length > 0), 'editable path');
      await planned();
    };

    await load();
    const original = await project();
    assert.deepEqual(aims(original), [null, null]);
    assert.equal(await facing(), 'Targets');
    await snapshot('1-before');

    // Escape leaves the path alone; then one key and one click aim the whole path, and a click anywhere on the HUB takes its middle.
    await key('l');
    assert.equal(await facing(), 'Look at a point', 'the panel shows the facing being picked');
    await snapshot('2-pick');
    await key('Escape');
    assert.equal(await evaluate(() => Boolean(document.querySelector('.look-at-pick'))), false, 'Escape stops picking');
    assert.equal(await facing(), 'Targets');
    await click('.toolrail [aria-label="Look at a point"]');
    await pressField({ x: HUB.x + 0.3, y: HUB.y - 0.3 });
    await planned();
    let doc = await project();
    assert.ok(aims(doc).every((point) => near(point, HUB, 1e-3)), 'every segment looks at the middle of the HUB');
    assert.deepEqual(doc.targets, original.targets, 'the rotation target is kept');
    assert.equal(await facing(), 'Look at a point');
    assert.ok(await has('The rotation target is kept'), 'the panel says the rotation target is kept');
    await snapshot('3-aimed');
    console.log('PASS one key and one click aim the whole path at the HUB');

    // The robot drawn on the field keeps facing the point while the path plays.
    await click('.pt-play');
    const errorsDeg = [];
    for (let index = 0; index < 40; index += 1) {
      errorsDeg.push(await evaluate((target) => {
        const match = document.querySelector('.field-robot').getAttribute('transform').match(/translate\(([-\d.e]+) ([-\d.e]+)\) rotate\(([-\d.e]+)\)/).slice(1).map(Number);
        const delta = Math.atan2(target.y - match[1], target.x - match[0]) - match[2] * Math.PI / 180;
        return Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta))) * 180 / Math.PI;
      }, worldToFieldImage(HUB)));
      await delay(40);
    }
    if (await evaluate(() => document.querySelector('.pt-play').getAttribute('aria-label').startsWith('Pause'))) await click('.pt-play');
    assert.ok(Math.max(...errorsDeg) < 0.5, 'the drawn robot faces the point during playback: ' + Math.max(...errorsDeg));
    console.log(`PASS the drawn robot stays within ${Math.max(...errorsDeg).toFixed(3)} degrees of the point during playback (${errorsDeg.length} readings)`);

    await undo();
    assert.deepEqual((await project()).waypoints, original.waypoints, 'one Undo restores the path');
    assert.equal(await facing(), 'Targets');
    await key('z', [mod, 'shift']);
    assert.ok(aims(await project()).every((point) => near(point, HUB, 1e-3)), 'Redo aims it again');

    // Waypoints added at the end and partway look at the same point.
    await planned(); await key('w');
    await pressField({ x: HUB.x + 1.7, y: HUB.y - 3 });
    await key('1'); await planned();
    const middle = await evaluate(() => {
      const line = document.querySelector('path[data-role="seg"][data-idx="0"]'), point = line.getPointAtLength(line.getTotalLength() * 0.5).matrixTransform(line.getScreenCTM());
      return { x: Math.round(point.x), y: Math.round(point.y) };
    });
    await press(middle, ['alt']);
    if (await evaluate(() => Boolean(document.querySelector('[aria-label="Preview waypoint insertion"]')))) await click('[aria-label="Preview waypoint insertion"] .primary');
    await planned();
    doc = await project();
    assert.equal(doc.waypoints.length, 5);
    assert.ok(aims(doc).every((point) => near(point, HUB, 1e-3)), 'added waypoints look at the same point');
    await snapshot('4-more-waypoints');
    console.log('PASS waypoints added at the end and partway keep looking at the point');

    // The point drags as one, snaps back to the HUB, and survives reopening.
    const moved = { x: HUB.x - 1, y: HUB.y - 1.2 };
    await key('Escape');
    await dragField(HUB, moved); await planned();
    doc = await project();
    assert.ok(aims(doc).every((point) => near(point, moved)), 'dragging moves the point for the whole path: ' + JSON.stringify(aims(doc)));
    await snapshot('5-moved');
    await load();
    assert.ok(await mark(), 'the point is on the field after reopening');
    assert.equal(await facing(), 'Look at a point');
    await dragField(aims(saved.paths[0])[0], { x: HUB.x + 0.08, y: HUB.y + 0.05 }); await planned();
    assert.ok(aims(await project()).every((point) => near(point, HUB, 1e-3)), 'the point snaps to the middle of the HUB');
    console.log('PASS the point moves as one, snaps to the HUB and survives reopening');

    // A segment with its own facing is counted, then aimed again with an Undo.
    await press(await evaluate(() => {
      const line = document.querySelector('path[data-role="seg"][data-idx="2"]'), point = line.getPointAtLength(line.getTotalLength() * 0.5).matrixTransform(line.getScreenCTM());
      return { x: Math.round(point.x), y: Math.round(point.y) };
    }));
    await click('#band-segment-facing'); await click('[role="option"]', 'Tangent');
    await key('Escape');
    assert.ok(await has('1 not aimed'));
    await planned(); await snapshot('6-one-not-aimed');
    await click('.pp-text-btn', 'Aim it too');
    await wait(() => has('Whole path now looks at the point'), 'the replaced facing is reported');
    await planned(); await snapshot('7-replaced-facing');
    await click('.field-status-action', 'Undo');
    assert.equal(aims(await project())[2], 'tangent', 'Undo gives the segment its own facing back');
    assert.equal(await has('Whole path now looks at the point'), false, 'the notice leaves with its edit');
    console.log('PASS a segment with its own facing is counted, replaced on request and restored by Undo');

    // Over the path the plan stays valid and Problems explains it.
    const waypoint = saved.paths[0].waypoints[2];
    await dragField(HUB, waypoint); await planned();
    await wait(() => evaluate(() => Boolean(document.querySelector('[data-problems-control],.field-issue-badge'))), 'problem shown');
    await click('.field-issue-badge');
    await wait(() => has('Drives over the point it looks at'), 'the problem is explained');
    await snapshot('8-over-the-point');
    console.log('PASS driving over the point plans and is explained');
    // On a waypoint, the waypoint is on top and the rest of the mark around it still belongs to the point.
    await key('Escape');
    const around = await evaluate((index) => {
      const box = document.querySelector(`rect[data-role="wp"][data-idx="${index}"]`).getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2;
      const spots = Array.from({ length: 16 }, (_, turn) => ({ x: Math.round(x + 12 * Math.cos(turn * Math.PI / 8)), y: Math.round(y + 12 * Math.sin(turn * Math.PI / 8)) }));
      return spots.filter((spot) => document.elementFromPoint(spot.x, spot.y)?.getAttribute('data-role') === 'aim');
    }, 2);
    assert.ok(around.length >= 8, 'the point can be reached around the waypoint it is on: ' + around.length + ' of 16 spots');
    const count = (await project()).waypoints.length;
    await press(around[0], ['shift']); await planned();
    assert.equal(await mark(), false, 'Shift-click beside the waypoint stops looking at the point');
    assert.equal((await project()).waypoints.length, count, 'the waypoint stays');
    console.log('PASS a point on a waypoint can still be reached');
    await undo(); await undo(); await planned();

    // Turning it off, from the panel or with Shift-click, brings the path's own facing back.
    await chooseFacing('Targets'); await planned();
    assert.deepEqual(aims(await project()), [null, null, 'tangent', null]);
    assert.equal(await mark(), false);
    await chooseFacing('Look at a point'); await click('.look-at-pick .primary'); await planned();
    assert.ok(aims(await project()).every((point) => near(point, HUB, 1e-3)), 'the HUB button aims the path without the field');
    await pressField({ x: HUB.x, y: HUB.y }, ['shift']);
    assert.deepEqual(aims(await project()), [null, null, null, null]);
    assert.equal(saved.paths[0].waypoints.length, 5, 'Shift-click on the point deletes no waypoint');
    assert.deepEqual(saved.paths[0].targets, original.targets);
    console.log('PASS choosing another facing or Shift-clicking the point turns it off');

    // A tank drive can't face a point, so nothing offers it.
    saved = { ...saved, robot: { ...saved.robot, drive: 'tank' } };
    await load();
    assert.equal(await evaluate(() => Boolean(document.querySelector('.toolrail [aria-label="Look at a point"]') || document.querySelector('#band-path-facing'))), false);
    await key('l');
    assert.equal(await evaluate(() => Boolean(document.querySelector('.look-at-pick'))), false);
    console.log('PASS a tank drive is not offered it');
    assert.deepEqual(errors, []);
  } catch (error) { console.error(error, errors); if (win) await snapshot('failure'); process.exitCode = 1; }
  finally { win?.destroy(); app.exit(process.exitCode || 0); }
});
