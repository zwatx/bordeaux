import fs from "node:fs";
import path from "node:path";

// Bounds all application JS, including dialogs, rather than only the initial chunk.
// Reviewed P2 problem controls cost 5,158 bytes above the 671,700-byte baseline; Focus adds 1,200.
// Focus preserves mounted library state, input ownership and stable sizing without new dependencies.
// P3 hover adds 5,932 measured bytes; the complete Problems menu with native trigger association adds 3,986.
// Precise local-deletion Undo and readable compact Push states bring the integrated app to 693,062 bytes.
// Named Save copy measured 697,860 bytes; the owner approved 684 KiB for this feature.
// Command placement, linked-point editing and explicit linked-path Include measured 705,119 bytes;
// the owner approved 690 KiB for the combined interaction improvements.
// Project row actions, portable LabVIEW links and precise Details measured 712,224 bytes;
// the owner approved 696 KiB for this combined increment.
// Every app chunk stays counted; worker/CSS ceilings are unchanged. Future growth needs review.
// The owner approved 708/204/141 KiB for waypoint-route optimization and the Routine redesign
// on 2026-10-17: measured app 724,077 B, worker 208,519 B and CSS 143,705 B.
// The owner approved 720/205/146 KiB later on 2026-10-17 for drag-preview parity, timeline
// command stacks and waypoint insertion, the split Push control, and the menu/Routine redesigns:
// measured app 734,507 B, worker 208,908 B and CSS 148,643 B.
// Blue-origin controls and guarded worker Flip add ~1 KiB beyond the previous application cap.
// Custom Windows chrome, dynamic-repeat controls and focused Space admission measure
// 742,860 application bytes together. The Robot page electrical drive model and its
// shared hard-limit physics bring the total to 747,485 bytes; keep every chunk counted
// with a 730 KiB cap. Combined CG load transfer, live robot reachability and the
// nonmodal update popover use a 736 KiB cap, with every chunk counted.
// Power settings/report controls add ~10 KiB; trajectory/routine analysis runs in the shared worker.
// Every application chunk remains counted.
// Point-link review, continuous playback and the Windows menu add the separately reviewed 8 KiB allowance.
// The styled tooltip layer and the toolbar update icon add 2 KiB.
// Includes explicit routine export controls and completion/error notices.
// Command search indexes and bounded Add result pages add 2 KiB.
// Directed headings, Focus recovery, routine seeking/path context and notice fixes measure 789,156 B.
// The independent UI review accepted this bounded increment; every application chunk stays counted.
// The routine Add filter, one-pick catalog commands, lane route focus/preview radios, insert-before and
// compatible-branch carry add 4,683 B (measured against HEAD at 789,213 B).
// Path/routine command groups and loops, the redesigned Commands lane and routine scrubber, and the inline
// loop/group editors measure 823,261 B (2026-11-14); 808 KiB keeps ~4 KiB headroom.
// The subsystem-aware command palette (shared command index and ranking, subsystem scope, detail column,
// keep-open Add and ranked Change command) measures 839,968 B (2026-11-14); 824 KiB keeps ~3.7 KiB headroom.
// Tangent editing, inline routine insertion, and compact status and Power reports use about 845 KB.
// The routine insertion slot and its left-rail path and command libraries (replacing the inline Add list) measure
// about 853 KB; 836 KiB keeps bounded headroom.
// Library folder drag and drop, sidebar range selection, batch deletion and the inline Move to menu measure
// 861,088 B against 853,185 B at HEAD (2026-11-18); 844 KiB keeps ~3 KiB headroom.
// Robot files inventory, comparison, and local copy add one 9 KiB allowance. Decoding and diff stay in main.
// Field-first comparison measures about 878.5 KB across all application chunks.
// Aligned, expandable event differences add about 1.8 KiB of application JavaScript.
// The key binding registry (rules, parsers, matching and labels) measures 886,016 B against 880,668 B at HEAD
// (2026-11-23); 866 KiB keeps under 1 KiB of headroom.
// Editing keys in the shortcuts dialog (recording, moving a key with Undo, Settings entry, and the keys a focused
// control declares for itself) measures 895,502 B against 886,374 B before it; 876 KiB keeps under 2 KiB of headroom.
// The sidebar refresh, linked-point picker and per-path Flip sheet measure about 909 KB together.
// Card-style library dragging (lifted card, closing slot, settle) and the empty-list menu measure 911,447 B against
// 909,185 B at HEAD (2026-11-24); 892 KiB keeps about 2 KiB of headroom.
// Timeline item menus (right-click and Shift+F10) measure 914,448 B against 911,504 B before them (2026-11-24);
// 895 KiB keeps about 2 KiB of headroom.
// Routine step dragging as lifted cards, Shift-click step deletion and footer alignment measure 917,066 B against
// 914,458 B before them (2026-11-25); 898 KiB keeps about 2 KiB of headroom.
// The official AprilTag layout (the vendored WPILib JSON, 5,070 B minified), the field Layers menu and the tag layer
// measure 928,759 B (2026-11-25); 910 KiB keeps about 3 KiB of headroom.
// Command loads (Robot page rows, the per-path planning reserve and the report row) measure 933,702 B against
// 930,996 B before them (2026-11-26); 914 KiB keeps about 2 KiB of headroom.
// The project's robot list, its cards, each robot's connection, the robot-hosted push folder and the marks on path
// limits above the robot's measure 938,040 B against 928,105 B before them (2026-11-26); 918 KiB keeps about 2 KiB.
// Robot cameras (their validation, the Robot page's Cameras section and its 3D drawing) measure 947,675 B against
// 938,040 B before them (2026-11-26); 928 KiB keeps about 2.5 KiB of headroom.
// Tag visibility and the Tags seen path color (the count on the path and graph, and the sight lines at the playhead)
// measure 952,097 B (2026-11-26); 932 KiB keeps about 2 KiB of headroom.
// The Optimize panel's Path and Heading tabs and the heading search's preview and apply measure 959,363 B against
// 952,097 B before them (2026-11-26); 939 KiB keeps about 2 KiB of headroom. The search itself runs in the worker.
// Robot tabs, power estimates on each command use (resolution, the inspectors' estimate and the Robot page's list of
// uses) and limits that follow the robot's max measure 978,849 B against 959,363 B before them (2026-11-27), with
// estimates kept across robot changes and Undo; 958 KiB keeps about 2 KiB of headroom.
// Robot files: the robot's details as a row in the Push review, and Pull from robot with its field-by-field review and
// one-step Undo measure 996,521 B (2026-11-27); the new modules alone minify to about 15.7 KB. Pulled details are
// validated by the host, so the project validator stays out of the page. 975 KiB keeps about 1.9 KiB of headroom.
// Review fixes for robot files (Pull bound to the project it reviewed, per-field rows for loads, breakers and bumper
// vertices, blocked Apply for errors elsewhere, dependent-field Undo, the transferable-field allowlist and the shared
// file name check) measure 1,004,691 B against 996,521 B (2026-11-27); 983 KiB keeps about 1.9 KiB of headroom.
// The routine Power report timing routine command steps by their estimated Runs for (the shared routine clock, the
// power timeline and the message naming steps without one) measures 1,007,773 B (2026-11-27), with concurrent robot
// file work in the same build; 986 KiB keeps about 1.9 KiB of headroom.
// Review fixes on that work (Pull refusing mistyped fields, the camera order row, End routine limits in routine power)
// measure 1,010,121 B (2026-11-27); 988 KiB keeps about 1.6 KiB of headroom.
// Touch and gesture input on the field (finger reach and slop, two-finger pinch, pinch-rate Ctrl+wheel, the field
// scrolling preference, long-press drags and the touch input marker) measures 1,015,843 B (2026-11-27); 994 KiB keeps
// about 2 KiB of headroom.
// Routine drive handoff, generated path and start-pose authoring add about 10 KB of measured application JS.
// Editor, routine and robot page fixes and the LabVIEW deploy target measure 1,032,163 B (2026-12-31).
// The rebuilt routine workspace (Add palette, step inspector, routine Flip and automatic previews) measures
// 1,063,650 B with those fixes (2026-12-31); 1041 KiB keeps about 2.3 KiB of headroom.
// Dragging field handles with a finger on a touchscreen Mac (a scroll after the cursor jumps to the finger) measures
// 1,066,322 B (2026-12-31); 1043 KiB keeps about 1.6 KiB of headroom.
// Keeping the robot code link after a wrong choice, checking "Slow here" before offering it and reading untouched limits
// against the robot measure 1,068,647 B (2026-12-31); 1045 KiB keeps about 1.4 KiB of headroom.
// Looking at a point for a whole path (the tool, its point on the field, the path's Facing and its notes) measures
// 1,076,772 B against 1,068,647 B before it (2026-12-31); 1053 KiB keeps about 1.5 KiB of headroom.
// Naming what a path hits in Paths, routines, Save and export, Find a way around, and the list of paths a save left out
// measure 1,087,930 B against 1,076,772 B before them (2026-12-31); 1064 KiB keeps about 1.6 KiB of headroom.
// Safer path defaults, following robot defaults, the Max all toggle and paired Max alpha editing measure 1,091,304 B
// against 1,087,930 B before them (2027-01-01); 1067 KiB keeps about 1.3 KiB of headroom.
// Putting a robot part on a field point (working out the robot's position, linked positions that follow it, the Robot
// page's Parts, the waypoint's row, the field marker and what linking says) measures 1,112,611 B against 1,091,304 B
// before it (2027-01-01); 1088 KiB keeps about 1.5 KiB of headroom.
const APPLICATION_JAVASCRIPT_BUDGET_BYTES = 1088 * 1024;
// Accepted-artifact validation, resumable search, and best-effort editing planning stay off the UI thread.
// Adding planPath and current geometry overlays costs about 20 KB versus the legacy worker.
// The measured worker is 195,729 bytes; 200 KiB keeps bounded headroom without removing the gate.
// Blue-origin Flip qualifies and rotates applied routes in the worker, outside the UI bundle.
// The default electrical drive model (motor presets, planning defaults and motoring-only
// module limits) measures 215,130 worker bytes.
// Load-dependent traction and force allocation bring the worker to 226,971 bytes.
// Shared-bus validation and on-demand thermal analysis bring the worker to ~234 KiB decimal.
// Dense trajectory validation preserves waypoint correspondence across sample grids (235,619 B).
// Shared solves, a faster reachability boundary search and leaner sample validation measure 238,219 B;
// 234 KiB keeps ~1.4 KiB headroom.
// The parallel route search (candidate pool, warm-up and a persistent optimizer worker) measures 243,763 B;
// 239 KiB keeps ~1 KiB headroom.
// Preserve mirrored stationary turns when a constraint boundary inserts a heading sample (244,970 B).
// The planner reads the field pack, which now carries the vendored WPILib AprilTag layout (5,070 B): 248,696 B
// (2026-11-25); 245 KiB keeps about 2 KiB of headroom.
// The search that keeps the drawn shape (handle-length descent, its two drivers and pool probes) measures 249,682 B;
// 245 KiB keeps ~1.2 KiB headroom.
// Both together, the AprilTag layout and the search that keeps the drawn shape, measure 254,072 B (2026-11-25);
// 250 KiB keeps about 2 KiB of headroom.
// Command load windows in path and routine power estimates measure 257,809 B (2026-11-26); 254 KiB keeps about 2 KiB.
// The planner check behind "Slow here" measures 260,039 B (2026-12-31); 256 KiB keeps about 2 KiB.
// Turning past a point under the robot, and its two notes, measure 261,821 B against 260,039 B before them
// (2026-12-31); 258 KiB keeps about 2.3 KiB of headroom.
// Working out and checking where a robot part puts the robot measures 271,755 B against 262,966 B before it
// (2027-01-01); 267 KiB keeps about 1.6 KiB of headroom.
const WORKER_JAVASCRIPT_BUDGET_BYTES = 267 * 1024;
// Native Windows chrome and the stable project/section header use a bounded 148 KiB CSS allowance.
// Preserve the reviewed 4 KiB increment for point links and the inset Windows menu.
// Direction controls, the routine scrubber and compact-label fixes measure 157,863 B.
// The routine Add filter, preview radios and the current route block add 1,082 B.
// Group/loop editors, the redesigned Commands lane and routine scrubber bring CSS to 163,823 B (2026-11-14).
// The routine insertion slot and its left-rail source library replace the inline Add styles at about 172 KB.
// The field comparison and changed-values layout measure about 176.5 KB.
// Event groups reuse the comparison table and add less than 1 KiB of styles.
// The editable shortcuts dialog measures 179,282 B against 177,817 B before it. Closed-right disclosure chevrons
// (popup triggers stay down) add little; 176 KiB still fits the combined styles (2026-11-24).
// Shared rail styles and the linked-point and Flip sheets measure about 186 KB together.
// Routine step drag cards, wells and transport-height footers measure 188,882 B against 187,080 B before them (2026-11-25).
// Robot cards with hover quick actions and the mark on capped limits measure 189,631 B against 189,047 B before them
// (2026-11-26), after removing the unused constraint bar styles; 186 KiB keeps about 0.8 KiB of headroom.
// The Cameras section and its 3D drawing measure 192,719 B against 189,631 B before them (2026-11-26); 189 KiB keeps
// about 0.8 KiB of headroom.
// Robot tabs replacing the robot cards, the rail's robot name and connection, the power estimate on command uses with
// the Robot page's list of uses, and the Max toggle on limits measure 198,328 B against 192,719 B before them
// (2026-11-26); 196 KiB keeps about 2.3 KiB of headroom.
// Routine motion rows and wrapping the extra insertion actions add about 0.3 KB.
// The rebuilt routine workspace measures 202,285 B (2026-12-31); 199 KiB keeps about 1.5 KiB of headroom.
// The Robot page's Parts and the waypoint's On this point row measure 203,806 B against 202,285 B before them (2027-01-01);
// 201 KiB keeps about 2 KiB of headroom.
const CSS_BUDGET_BYTES = 201 * 1024;
const rendererDirectory = path.resolve("dist-renderer");
const renderer = path.join(rendererDirectory, "index.html");

if (!fs.existsSync(renderer)) {
  throw new Error("Built renderer is missing; run npm run build:renderer first");
}

const html = fs.readFileSync(renderer, "utf8");

function tagResources(tagName, attribute) {
  const tags = [...html.matchAll(new RegExp(`<${tagName}\\b[^>]*>`, "gi"))].map((match) => match[0]);
  return tags.flatMap((tag) => {
    const match = tag.match(new RegExp(`\\b${attribute}\\s*=\\s*(["'])(.*?)\\1`, "i"));
    return match ? [match[2]] : [];
  });
}

function resolveRendererResource(resource, baseDirectory = rendererDirectory) {
  if (/^[a-z][a-z\d+.-]*:/i.test(resource) || resource.startsWith("//") || /[?#]/.test(resource)) {
    throw new Error(`Renderer resources must be local files without query strings: ${resource}`);
  }
  const file = path.resolve(baseDirectory, resource);
  const relative = path.relative(rendererDirectory, file);
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
      || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    throw new Error(`Missing or unsafe renderer resource: ${resource}`);
  }
  return file;
}

function collectFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? collectFiles(file) : [file];
  });
}

const scriptTags = [...html.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
const sources = tagResources("script", "src");
const linkTags = [...html.matchAll(/<link\b[^>]*>/gi)].map((match) => match[0]);
const stylesheets = linkTags
  .filter((tag) => /\brel\s*=\s*(["'])stylesheet\1/i.test(tag))
  .flatMap((tag) => {
    const match = tag.match(/\bhref\s*=\s*(["'])(.*?)\1/i);
    return match ? [match[2]] : [];
  });
const modulePreloads = linkTags
  .filter((tag) => /\brel\s*=\s*(["'])modulepreload\1/i.test(tag))
  .flatMap((tag) => {
    const match = tag.match(/\bhref\s*=\s*(["'])(.*?)\1/i);
    return match ? [match[2]] : [];
  });

if (!html.includes("Content-Security-Policy")) throw new Error("The renderer must define a Content Security Policy");
if (!html.includes('<div id="root"></div>')) throw new Error("The renderer is missing its root element");
if (/<style\b/i.test(html) || scriptTags.some((tag) => !/\bsrc\s*=/i.test(tag))) {
  throw new Error("Renderer code and styles must stay outside index.html");
}
if (scriptTags.some((tag) => !/\btype\s*=\s*(["'])module\1/i.test(tag))) {
  throw new Error("Every renderer script must be an ES module");
}
if (sources.length === 0) throw new Error("The renderer has no application scripts");
if (stylesheets.length === 0) throw new Error("The renderer has no stylesheet");
if (new Set([...stylesheets, ...modulePreloads, ...sources]).size !== stylesheets.length + modulePreloads.length + sources.length) {
  throw new Error("The renderer loads the same resource more than once");
}

for (const resource of [...stylesheets, ...modulePreloads, ...sources]) resolveRendererResource(resource);

for (const stylesheet of stylesheets) {
  const file = resolveRendererResource(stylesheet);
  const css = fs.readFileSync(file, "utf8");
  for (const match of css.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gi)) {
    const resource = match[2];
    if (resource.startsWith("data:")) continue;
    resolveRendererResource(resource, path.dirname(file));
  }
}

const files = collectFiles(rendererDirectory);
const forbidden = files.find((file) => /\.(?:map|d\.[cm]?ts|[cm]?ts|tsx)$/i.test(file)
  || /react(?:-dom)?\.development(?:\.min)?\.js$/i.test(file));
if (forbidden) throw new Error(`Renderer output contains development-only content: ${path.relative(rendererDirectory, forbidden)}`);

const javascript = files.filter((file) => file.endsWith(".js"));
const css = files.filter((file) => file.endsWith(".css"));
const javascriptBytes = javascript.reduce((total, file) => total + fs.statSync(file).size, 0);
const workerJavascript = javascript.filter((file) => /^path-preview-worker-[^.]+\.js$/.test(path.basename(file)));
const applicationJavascript = javascript.filter((file) => !workerJavascript.includes(file));
const applicationJavascriptBytes = applicationJavascript.reduce((total, file) => total + fs.statSync(file).size, 0);
const workerJavascriptBytes = workerJavascript.reduce((total, file) => total + fs.statSync(file).size, 0);
const cssBytes = css.reduce((total, file) => total + fs.statSync(file).size, 0);
if (applicationJavascriptBytes > APPLICATION_JAVASCRIPT_BUDGET_BYTES) {
  throw new Error(`Renderer application JavaScript is ${applicationJavascriptBytes.toLocaleString()} bytes; budget is ${APPLICATION_JAVASCRIPT_BUDGET_BYTES.toLocaleString()} bytes`);
}
if (workerJavascriptBytes > WORKER_JAVASCRIPT_BUDGET_BYTES) {
  throw new Error(`Renderer worker JavaScript is ${workerJavascriptBytes.toLocaleString()} bytes; budget is ${WORKER_JAVASCRIPT_BUDGET_BYTES.toLocaleString()} bytes`);
}
if (cssBytes > CSS_BUDGET_BYTES) {
  throw new Error(`Renderer CSS is ${cssBytes.toLocaleString()} bytes; budget is ${CSS_BUDGET_BYTES.toLocaleString()} bytes`);
}

const builtJavaScript = javascript.map((file) => fs.readFileSync(file, "utf8")).join("\n");
if (/react(?:-dom)?\.development(?:\.min)?\.js/i.test(builtJavaScript)) {
  throw new Error("Development React must not ship in the renderer bundle");
}

console.log(`Verified built renderer (${applicationJavascript.length} application JavaScript file, ${applicationJavascriptBytes.toLocaleString()} bytes; ${workerJavascript.length} worker JavaScript file, ${workerJavascriptBytes.toLocaleString()} bytes; ${javascriptBytes.toLocaleString()} total JS bytes; ${css.length} stylesheet, ${cssBytes.toLocaleString()} CSS bytes)`);
