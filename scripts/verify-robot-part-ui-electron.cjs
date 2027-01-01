// Drives the built app with native input to put a part of the robot on a field point: add the part, choose it at a
// waypoint, drag and type the point, turn the robot, flip, optimize, reopen, undo and delete the part. Every step
// measures the part against its point in the saved project. Then it links paths: one part per linked spot, what linking
// says and does, and the positions that are hard to work out. Launched by verify-robot-part-ui.mjs after npm run build.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const { worldToFieldImage } = require('../dist-electron/core/field/imageCalibration.js');
const { buildWaypoints } = require('../dist-electron/core/project/defaults.js');
const { getPlanner } = require('../dist-electron/core/planners/index.js');
const { placementErrors } = require('../dist-electron/core/planners/placementIssues.js');
const output = process.env.BORDEAUX_ROBOT_PART_UI_OUTPUT;
app.setPath('userData', path.join(output, 'user-data'));
app.commandLine.appendSwitch('force-device-scale-factor', '1');
const mod = process.platform === 'darwin' ? 'meta' : 'control';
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
const has = (text) => evaluate((text) => document.body.textContent.includes(text), text);
const near = (a, b, tolerance = 0.03) => Math.hypot(a.x - b.x, a.y - b.y) <= tolerance;
const choice = () => evaluate(() => document.querySelector('#band-waypoint-part')?.textContent.trim() ?? null);
async function choosePart(label) { await click('#band-waypoint-part'); await click('[role="option"]', label); await planned(); }
const selectWaypoint = async (index) => { await click('.pt-wp[data-selection="wp:' + index + '"], [data-selection="wp:' + index + '"]'); await planned(); };
async function enter(text) {
  await key('Home'); await key('End', ['shift']); await win.webContents.insertText(text);
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' }); win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
  await delay(250);
}
/** Types into a field of the docked panel by its label. */
async function typeBand(label, text) {
  const id = await evaluate((label) => [...document.querySelectorAll('.path-band .numrow')].find((row) => row.querySelector('.numlbl')?.textContent === label)?.querySelector('input').id, label);
  assert.ok(id, 'panel field ' + label);
  await click('#' + CSS_escape(id)); await enter(text); await planned();
}
const CSS_escape = (id) => id.replace(/[^\w-]/g, (character) => '\\' + character);
async function typeRobot(label, text) { await click(`#settings-parts input[aria-label="${label}"]`); await enter(text); }
async function page(name) { await click('.places .place', name); await delay(300); if (name === 'Paths') await planned(); }
async function robotParts() { await page('Robot'); await click('.settings-nav button', 'Parts'); await wait(() => evaluate(() => Boolean(document.getElementById('settings-parts'))), 'parts section'); }
/** How far the planner leaves each part from its point, for what the app just saved. */
async function measure(label, index = 0) {
  const doc = (await project(), saved.paths[index]), result = getPlanner('profiledSpline').generate({ path: doc, robot: saved.robot, field: saved.field });
  assert.deepEqual(result.diagnostics.filter((issue) => issue.severity === 'error'), [], label);
  const misses = placementErrors(doc, saved.robot, result);
  assert.ok(misses.length, label + ': a part is placed');
  assert.ok(misses.every(({ missM }) => missM < 0.001), label + ': ' + JSON.stringify(misses));
  console.log(`MEASURED ${label}: ${Math.max(...misses.map(({ missM }) => missM * 1000)).toFixed(4)} mm`);
  return doc;
}

ipcMain.handle('branches:restore', () => ({ project: saved }));
ipcMain.handle('branches:catalog', () => ({ catalog: { projectName: 'Fixture', commands: [], warnings: [] }, bookmarkId: 'fixture' }));
ipcMain.handle('branches:connection', () => null);
ipcMain.handle('branches:save', (_event, next) => { saved = next; saves += 1; return { saved: true }; });

const switchPath = async (id) => { await click('[data-library-item="' + id + '"]'); await wait(() => evaluate((id) => document.querySelector('[data-library-item="' + id + '"]')?.getAttribute('aria-current') === 'true', id), 'path ' + id); await planned(); };
const notice = () => evaluate(() => document.querySelector('.field-status.error')?.textContent ?? '');
const review = () => evaluate(() => document.querySelector('.pl-review')?.textContent ?? '');
const commitDisabled = () => evaluate(() => document.querySelector('dialog.point-links .qbtn.primary').disabled);
/** Opens the link dialog for a waypoint of the open path and picks another path's waypoint, without linking yet. */
async function pickLink(index, pathId, toIndex) {
  await selectWaypoint(index); await click('#band-waypoint-link');
  await wait(() => evaluate(() => Boolean(document.querySelector('dialog.point-links'))), 'link dialog');
  await click('[data-link-path="' + pathId + '"]'); await click('[data-link-target="' + pathId + ':' + toIndex + '"]');
  await wait(async () => (await review()).length > 60, 'what linking does');
}
const coordinates = (doc) => doc.waypoints.map(({ x, y }) => [x, y]);

/** Several paths, some linked, each with a spot that used to go wrong. */
async function linkedPaths(corpus, load) {
  const base = structuredClone(corpus.paths.find((item) => item.id === 'corpus-neutral-stop'));
  const make = (id, name, points, extra = {}) => ({ ...structuredClone(base), id, name, headingMode: 'targets', driveBackward: false, markers: [], ranges: [], targets: [], waypoints: buildWaypoints(points), ...extra });
  const claw = { id: 'claw', name: 'Claw', centerM: { x: 0.45, y: 0.2 } }, hook = { id: 'hook', name: 'Hook', centerM: { x: -0.3, y: 0 } };
  const fixture = {
    ...corpus, pathLinks: [], routines: [], robot: { ...corpus.robot, parts: [claw, hook] }, editor: { activePathId: 'collect' },
    paths: [
      make('collect', 'Collect', [{ x: -1.9, y: 1.1, theta: 0, stop: true }, { x: -0.1, y: 1.5, theta: 35, thetaOn: true }, { x: 1.9, y: 1.1, theta: 0, stop: true }]),
      make('score', 'Score', [{ x: -1.9, y: -1.6, theta: 0, stop: true }, { x: 0.2, y: -1.2, theta: 90, thetaOn: true }, { x: 1.9, y: -1.6, theta: 0, stop: true }]),
      make('return', 'Return', [{ x: -1.5, y: 2.6, theta: 0, stop: true }, { x: 0.6, y: 2.9, theta: 0, thetaOn: true }, { x: 2, y: 2.6, theta: 0, stop: true }]),
      make('edge', 'Edge', [{ x: 5.5, y: 1.4, theta: 0, stop: true }, { x: 7.91, y: 2.1, theta: 90, thetaOn: true, stop: true }]),
      make('short', 'Short', [{ x: 0, y: -2.6, segType: 'line', stop: true }, { x: 0.8, y: -2.6, stop: true }], { headingMode: 'tangent' }),
      make('around', 'Around', [{ x: -6.3, y: 0.3, theta: 0, stop: true }, { x: -1.9, y: 0.4, theta: 20, thetaOn: true }, { x: 0, y: 0.5, theta: 0, stop: true }]),
    ],
  };
  const byId = (id) => saved.paths.find((item) => item.id === id), indexOf = (id) => saved.paths.findIndex((item) => item.id === id);
  saved = structuredClone(fixture);
  await load();

  // Linking a waypoint with a part: the dialog says the part's point moves, and the destination stays.
  await selectWaypoint(1); await choosePart('Claw');
  await pickLink(1, 'score', 1);
  assert.match(await review(), /The destination stays where it is\. The robot moves there, so Claw’s point moves to /);
  await snapshot('11-link-moves-the-part'); await click('dialog.point-links .qbtn.primary'); await planned();
  await measure('linked', indexOf('collect'));
  assert.deepEqual(coordinates(byId('score')), coordinates(fixture.paths[1]), 'the destination stays');
  assert.ok(near(byId('collect').waypoints[1], byId('score').waypoints[1], 1e-9));
  const linked = structuredClone(saved);
  console.log('PASS linking a part says where its point goes and leaves the destination');

  // The other waypoint can't have a part too. It says so, and nothing changes.
  await switchPath('score'); await selectWaypoint(1); await choosePart('Hook');
  await wait(async () => (await notice()).includes('One part per linked spot'), 'the second part is refused');
  assert.match(await notice(), /Waypoint 1 · Collect already puts Claw on its point, and Waypoint 1 · Score is linked to it\. Set Waypoint 1 · Collect to Center or unlink Waypoint 1 · Score, then try again\./);
  assert.equal(await choice(), 'Center');
  await snapshot('12-second-part-refused');
  await project(); assert.deepEqual(saved.paths, linked.paths, 'a refused part changes nothing');
  await click('.field-status-action', 'Dismiss');
  await click('.path-band button', 'More'); await wait(() => has('Linked to Waypoint 1 · Collect, which has Claw on its point.'), 'what the linked waypoint does');
  await snapshot('13-linked-waypoint');
  await key('Escape'); await delay(200); if (await has('Linked to Waypoint 1 · Collect, which has')) await click('.path-band button', 'More');
  console.log('PASS a second part on a linked spot is refused with what to do instead');

  // Moving the linked waypoint takes the part's point along; Undo and reopening bring back exactly what was there.
  await dragField(linked.paths[1].waypoints[1], { x: 0.6, y: -0.7 }); await planned();
  await measure('linked waypoint dragged', indexOf('collect'));
  assert.ok(near(byId('score').waypoints[1], { x: 0.6, y: -0.7 }) && near(byId('collect').waypoints[1], byId('score').waypoints[1], 1e-9));
  await undo(); await planned(); await project();
  assert.deepEqual(saved.paths.map(coordinates), linked.paths.map(coordinates), 'Undo moves everything back exactly');
  assert.deepEqual(byId('collect').waypoints[1].place, linked.paths[0].waypoints[1].place);
  await load(); await project();
  assert.deepEqual(saved.paths, linked.paths, 'reopening moves nothing');
  console.log('PASS linked waypoints move together, undo exactly and reopen unchanged');

  // Two spots that each have a part can't be joined: the dialog says so before anything happens.
  await switchPath('return'); await selectWaypoint(1); await choosePart('Hook'); await project();
  const both = structuredClone(saved.paths);
  await pickLink(1, 'collect', 1);
  assert.match(await review(), /These points can’t be linked.*One linked spot holds one part\./);
  assert.equal(await commitDisabled(), true);
  await snapshot('14-link-refused'); await key('Escape'); await project();
  assert.deepEqual(saved.paths, both);
  console.log('PASS the dialog refuses to join two spots that each have a part');

  // Optimize and the linked part: the point and the linked waypoint stay.
  await switchPath('collect'); await selectWaypoint(1);
  await click('.optimizer-toggle'); await click('.optimizer-main');
  await wait(() => evaluate(() => !document.querySelector('.optimizer-progress')), 'linked search finished');
  await delay(300);
  if (await evaluate(() => document.querySelector('.optimizer-main')?.textContent.startsWith('Apply'))) await click('.optimizer-main');
  await planned(); await measure('optimized while linked', indexOf('collect'));
  assert.deepEqual(byId('collect').waypoints.find((waypoint) => waypoint.place).place, linked.paths[0].waypoints[1].place);
  assert.deepEqual(coordinates(byId('score')), coordinates(linked.paths[1]), 'Optimize leaves the linked path');
  await click('.optimizer-toggle');
  console.log('PASS Optimize leaves a linked part and the other path alone');

  // Facing a point with the robot against the field's edge: it already faces it, so it stays.
  await switchPath('edge'); await selectWaypoint(1); await choosePart('Claw'); await measure('at the field edge', indexOf('edge'));
  const edge = byId('edge').waypoints[1], target = { x: edge.x, y: edge.y + 1.2 };
  saved.paths[indexOf('edge')].waypoints[0].segmentHeadingMode = 'lookAt'; saved.paths[indexOf('edge')].waypoints[0].segmentLookAt = target;
  saved.editor = { activePathId: 'edge' };
  await load(); await project();
  assert.ok(near(byId('edge').waypoints[1], edge, 1e-6), 'a robot that already faces the target stays: ' + JSON.stringify([edge, byId('edge').waypoints[1]]));
  await selectWaypoint(1); await snapshot('15-look-at-edge');
  await dragField(byId('edge').waypoints[1].place.point, { x: 7.2, y: 2.4 }); await planned();
  await measure('look-at point moved', indexOf('edge'));
  console.log('PASS a part stays on its point at the field edge while the robot faces a target');

  // A straight stretch that follows the path and is barely longer than the part reaches.
  await switchPath('short'); await selectWaypoint(1); await choosePart('Claw');
  assert.deepEqual((await measure('short path-following stretch', indexOf('short'))).waypoints[1].place.point, { x: 0.8, y: -2.6 });
  await snapshot('16-short-stretch');
  console.log('PASS a short stretch that follows its path reaches the point');

  // A route around an obstacle keeps the part on its point.
  await switchPath('around'); await selectWaypoint(1); await choosePart('Claw');
  const spot = (await measure('before the way around', indexOf('around'))).waypoints[1].place;
  await click('.field-issue-badge'); await click('button', 'Find a way around');
  await wait(() => evaluate(() => Boolean(document.querySelector('.optimizer-main')) && !document.querySelector('.optimizer-progress')), 'way around searched');
  await wait(() => evaluate(() => document.querySelector('.optimizer-main')?.textContent.startsWith('Apply')), 'a way around');
  await snapshot('17-way-around'); await click('.optimizer-main'); await planned();
  assert.deepEqual((await measure('around the obstacle', indexOf('around'))).waypoints.find((waypoint) => waypoint.place).place, spot);
  await click('.optimizer-toggle');
  console.log('PASS Find a way around keeps the part on its point');

  // A copied path keeps its part on the same point, unlinked, and says so.
  const beforeCopy = structuredClone(saved.paths);
  await switchPath('collect');
  await click('[aria-label="Actions for Collect"]');
  await click('[role="menuitem"]', 'Duplicate'); await wait(() => has('The copy isn’t linked where it has a robot part'), 'the copy is explained');
  await snapshot('18-copy'); await planned(); await project();
  const copy = saved.paths.find((item) => !beforeCopy.some(({ id }) => id === item.id));
  assert.ok(!copy.waypoints[1].positionLink && near(copy.waypoints[1], byId('collect').waypoints[1], 1e-9));
  assert.deepEqual(copy.waypoints[1].place, byId('collect').waypoints[1].place);
  assert.deepEqual(saved.paths.filter((item) => item !== copy), beforeCopy, 'copying moves nothing');
  console.log('PASS a copied path keeps its part without the link');

  // A project from a development build, with two parts on one linked spot, opens without moving anything.
  saved = structuredClone(linked);
  saved.paths[1].waypoints[1].place = { part: 'hook', point: { x: 0.2, y: -1.5 } };
  const early = structuredClone(saved.paths);
  await load(); await wait(() => has('Unlinked Waypoint 1 · Score'), 'the unlinked waypoint is named');
  assert.ok(await has('Nothing moved, and every part is still on its point.'));
  await snapshot('19-two-parts-opened'); await project();
  assert.deepEqual(saved.paths.map(coordinates), early.map(coordinates));
  assert.deepEqual(saved.paths.map((item) => item.waypoints.map((waypoint) => waypoint.place?.part)).slice(0, 2), [[undefined, 'claw', undefined], [undefined, 'hook', undefined]]);
  assert.equal(byId('score').waypoints[1].positionLink, undefined);
  console.log('PASS a project with two parts on one spot opens unlinked, explained and unmoved');
}

app.whenReady().then(async () => {
  try {
    const corpus = JSON.parse(await fs.readFile('benchmarks/planner-corpus/v3/corpus.bordeaux.json', 'utf8'));
    const first = structuredClone(corpus.paths.find((item) => item.id === 'corpus-neutral-stop'));
    Object.assign(first, { name: 'Collect', headingMode: 'targets', driveBackward: false, markers: [], ranges: [], targets: [],
      waypoints: buildWaypoints([
        { x: -1.9, y: 1.1, theta: 0, stop: true },
        { x: -0.1, y: 1.5, theta: 35 },
        { x: 1.9, y: 1.1, theta: 0, stop: true },
      ]) });
    delete first.waypoints[1].thetaOn;
    saved = { ...corpus, paths: [first], pathLinks: [], routines: [], editor: { activePathId: first.id } };
    delete saved.robot.parts;
    if (saved.robot.planning) delete saved.robot.planning.intake;
    win = new BrowserWindow({ show: true, width: 1440, height: 900, useContentSize: true, webPreferences: { preload: path.join(__dirname, 'verify-command-branches-ui-preload.cjs'), sandbox: false, contextIsolation: true, backgroundThrottling: false } });
    win.webContents.on('console-message', (details) => { if (details.level === 'error' && !details.message.startsWith("Loading the font 'data:")) errors.push(details.message); });
    const load = async () => {
      await win.loadFile(path.resolve('dist-renderer/index.html'));
      app.focus({ steal: true }); win.focus(); win.webContents.focus();
      await wait(() => evaluate(() => document.querySelectorAll('.pt-wp').length > 0), 'editable path');
      await planned();
    };

    // Without a part there is nothing to choose.
    await load();
    await selectWaypoint(1);
    assert.equal(await choice(), null, 'a robot without parts shows no new row');
    await snapshot('1-no-parts');
    const original = await project();
    assert.ok(!original.waypoints.some((waypoint) => waypoint.place));
    console.log('PASS a robot without parts shows nothing new');

    // Add one on the Robot page.
    await robotParts();
    assert.ok(await has('No parts'));
    await click('#settings-parts .rp-part-add');
    await typeRobot('Part name', 'Claw'); await typeRobot('Claw forward of center', '0.45'); await typeRobot('Claw left of center', '0.2');
    await project();
    assert.deepEqual(saved.robot.parts.map(({ name, centerM }) => ({ name, centerM })), [{ name: 'Claw', centerM: { x: 0.45, y: 0.2 } }]);
    await snapshot('2-robot-parts');
    await click('.settings-nav button', 'Dimensions'); await delay(300); await snapshot('2b-robot-preview');
    console.log('PASS a part is added, named and placed on the robot');
    await page('Paths');

    // Choose it: the point stays, the robot moves, and the heading the robot only passed through is set.
    await selectWaypoint(1);
    assert.equal(await choice(), 'Center');
    assert.ok(await evaluate(() => { const label = document.querySelector('.pp-part .pp-row-label'); return label.scrollWidth <= label.clientWidth; }), 'the row\'s label fits');
    await snapshot('3-before-choosing');
    await choosePart('Claw');
    let doc = await measure('chosen');
    assert.deepEqual(doc.waypoints[1].place.point, { x: original.waypoints[1].x, y: original.waypoints[1].y }, 'the point stays');
    assert.equal(doc.waypoints[1].thetaOn, true, 'the heading is set');
    assert.ok(!near(doc.waypoints[1], original.waypoints[1], 0.3), 'the robot moves');
    await snapshot('4-part-on-point');
    console.log('PASS choosing a part keeps the point and moves the robot');

    // The point drags and types like any waypoint.
    const spot = { x: 0.1, y: 1.9 };
    await dragField(doc.waypoints[1].place.point, spot); await planned();
    doc = await measure('dragged');
    assert.ok(near(doc.waypoints[1].place.point, spot), 'dragging moves the point: ' + JSON.stringify(doc.waypoints[1].place.point));
    await typeBand('X', '0.25'); await typeBand('Y', '1.75');
    doc = await measure('typed');
    assert.deepEqual(doc.waypoints[1].place.point, { x: 0.25, y: 1.75 });
    const typed = doc.waypoints[1];
    await typeBand('Heading', '-60');
    doc = await measure('turned');
    assert.deepEqual(doc.waypoints[1].place, typed.place, 'turning the robot leaves the point');
    assert.ok(!near(doc.waypoints[1], typed, 0.3), 'turning moves the robot around the point');
    await snapshot('5-turned');
    await undo(); doc = await measure('undone');
    assert.deepEqual([doc.waypoints[1].x, doc.waypoints[1].y, doc.waypoints[1].theta], [typed.x, typed.y, typed.theta], 'Undo brings the robot back exactly');
    await key('z', [mod, 'shift']); await measure('redone'); await undo();
    console.log('PASS the point drags and types, and the robot turns around it');

    // More says where the robot itself is.
    await click('.path-band button', 'More'); await wait(() => has('Robot center:'), 'robot center in More');
    await snapshot('6-more');
    await key('Escape'); await delay(200);
    if (await has('Robot center:')) await click('.path-band button', 'More');
    await selectWaypoint(1);

    // Editing another waypoint leaves it; reopening works it out again; a longer part moves the robot, not the point.
    await dragField(doc.waypoints[2], { x: 2.1, y: 0.8 }); await planned();
    assert.deepEqual((await measure('another waypoint moved')).waypoints[1].place, typed.place);
    const before = saved.paths[0].waypoints;
    await load();
    assert.deepEqual((await measure('reopened')).waypoints, before, 'reopening moves nothing');
    await robotParts(); await typeRobot('Claw forward of center', '0.6');
    doc = await measure('longer part');
    assert.deepEqual(doc.waypoints[1].place, typed.place);
    assert.ok(!near(doc.waypoints[1], before[1], 0.1), 'the robot moves back for a longer part');
    await typeRobot('Claw forward of center', '0.45');
    assert.ok(near((await measure('part back to its first place')).waypoints[1], before[1], 1e-6));
    await page('Paths');
    console.log('PASS it stays on its point through other edits, reopening and a changed robot');

    // Optimize finds a faster way through a badly bent curve without moving the part, and says so when it can't.
    await selectWaypoint(1);
    await dragField(saved.paths[0].waypoints[1].nextC, { x: 0.3, y: 3 }); await planned();
    const bent = (await measure('curve bent')).waypoints;
    assert.deepEqual(bent[1].place, typed.place);
    await click('.optimizer-toggle');
    await click('.optimizer-main');
    await wait(() => evaluate(() => !document.querySelector('.optimizer-progress')), 'search finished');
    await wait(() => evaluate(() => document.querySelector('.optimizer-main')?.textContent.startsWith('Apply')), 'a faster route');
    await snapshot('7-optimized');
    await click('.optimizer-main'); await planned();
    doc = await measure('optimized and applied');
    assert.notDeepEqual(doc.waypoints, bent, 'the route changed');
    assert.deepEqual(doc.waypoints.find((waypoint) => waypoint.place).place, typed.place);
    await undo(); await undo(); await planned();
    assert.ok(near((await project()).waypoints[1], before[1], 1e-6));
    console.log('PASS Optimize applies a faster route with the part still on its point');
    await click('.optimizer-toggle');
    await selectWaypoint(1); await click('.path-band [aria-label="Free heading"]'); await planned();
    await measure('heading freed');
    await click('.optimizer-toggle'); await click('.optimizer-main');
    await wait(() => has('can\'t keep the robot part on its point at waypoint 1'), 'Optimize says why it is unavailable');
    await snapshot('7b-optimize-unavailable');
    await click('.optimizer-toggle'); await undo(); await planned();
    console.log('PASS Optimize says it is unavailable when a new curve would turn the robot there');

    // A flipped copy is built around the mirrored point.
    await click('.field-flip'); await evaluate(() => document.querySelector('input[name="pf-direction"][value="vertical"]').click());
    await click('.pf-commit'); await wait(() => evaluate(() => !document.querySelector('dialog.path-flip')), 'flipped'); await planned();
    await measure('original after the flip');
    const flippedIndex = saved.paths.findIndex((item) => item.id !== first.id), flipped = await measure('flipped copy', flippedIndex);
    assert.deepEqual(flipped.waypoints[1].place.point, { x: typed.place.point.x, y: -typed.place.point.y });
    await selectWaypoint(1); await snapshot('8-flipped');
    await undo(); await planned();
    console.log('PASS a flipped copy puts the part on the mirrored point');

    // Deleting the part asks first, then the waypoint says what is missing and nothing moves.
    await robotParts(); await click('#settings-parts [aria-label="Delete Claw"]');
    assert.ok(await has('Used by 1 waypoint')); await snapshot('9-delete-part');
    await click('.rp-part-confirm button', 'Delete'); await page('Paths'); await selectWaypoint(1);
    assert.equal(await choice(), 'Missing part');
    assert.ok(near((await project()).waypoints[1], before[1], 1e-6), 'nothing moves');
    await click('.field-issue-badge'); await wait(() => has('This robot doesn’t have that part'), 'the missing part is explained');
    await snapshot('10-missing-part');
    console.log('PASS deleting a used part asks first and is explained');

    // Back to the center, the point stays and the path is ordinary again.
    await key('Escape'); await selectWaypoint(1); await choosePart('Center');
    doc = await project();
    assert.ok(!('place' in doc.waypoints[1]) && near(doc.waypoints[1], typed.place.point, 1e-6));
    console.log('PASS choosing Center makes it an ordinary waypoint again');

    await linkedPaths(corpus, load);
    assert.deepEqual(errors, []);
  } catch (error) { console.error(error, errors); if (win) await snapshot('failure'); process.exitCode = 1; }
  finally { win?.destroy(); app.exit(process.exitCode || 0); }
});
