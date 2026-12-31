import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StepInspector, RoutineTransport } from '../src/renderer/components/RoutineInspector';
import { RoutinePanel, RoutineSummary, addMenuSteps } from '../src/renderer/components/RoutinePanel';
import { PREVIEW_HELP, RoutineViewTools, RoutineWorkspace } from '../src/renderer/components/RoutineWorkspace';
import { AUTO } from '../src/renderer/lib/routineModel';
import { createDemoProject } from '../src/core/project/defaults';

// Routine flow redesign: closings and loop-backs follow authored flow (AUTO.flowSummary), never the preview route,
// and unsupported saved data is described truthfully.
const catalog = { authoritative: true, generatedSchemaVersion: '1.2', commands: [],
  conditions: [{ id: 'full', label: 'Enough pieces' }], builtIns: [{ id: 'bordeaux.wait', kind: 'wait' }] };
const paths = [{ id: 'a', name: 'Score path' }, { id: 'b', name: 'Collect path' }, { id: 'c', name: 'Return path' }];
const path = (id, ref) => ({ id, type: 'path', ref });
const end = (id, scope = 'routine') => ({ id, type: 'end', scope });
const decision = (id, then, otherwise, labels = {}) => ({ id, type: 'decision', cond: 'full', then, else: otherwise, ...labels });
const repeat = (id, nodes, extra = {}) => ({ id, type: 'repeat', times: 3, nodes, ...extra });
const wait = (id) => ({ id, type: 'builtin', builtinId: 'bordeaux.wait', arguments: { durationS: 1 } });
const text = (html) => html.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

// Path plans are pending in these fixtures; flow structure and closings do not depend on them.
function panel(nodes, extra = {}, planning = { status: 'pending', values: {} }) {
  const routine = { id: 'r', name: 'R', nodes };
  const run = AUTO.buildRun(routine, [], {}, {}, 'profiledSpline', catalog, planning);
  const issues = AUTO.analyze(routine, paths, catalog);
  const html = renderToStaticMarkup(React.createElement(RoutinePanel, { routine, run, issues, paths, running: false, acq: { outcomes: {} }, catalog, ...extra }));
  const closings = [...html.matchAll(/<div class="rt-close[^"]*"[^>]*>([\s\S]*?)<\/span><\/div>/g)].map((match) => text(match[1]));
  return { html, closings, plain: text(html) };
}

describe('routine flow closings follow authored outcomes', () => {
  it('lets the fallback wrapper own its nested path row’s indentation', () => {
    const fallback = { ...path('fallback', 'a'), startPoseCheck: { distanceM: 0.2, headingRad: 0.1 } };
    const { html } = panel([repeat('outer', [{ id: 'generate', type: 'generateAndFollow', fallback }])]);
    expect(html).toMatch(/rt-motion-failure" style="--depth:1">If generation fails[\s\S]*?data-id="fallback" style="--depth:0"/);
  });

  it('puts the flow step number inside the focused row and gives its stop rule once', () => {
    const nodes = [repeat('loop', [wait('nested')], { until: { source: 'condition', conditionId: 'full' } }), wait('after')];
    const { html } = panel(nodes);
    const bodies = [...html.matchAll(/<button class="rt-step-body"[^>]*>([\s\S]*?)<\/button>/g)].map((match) => text(match[1]));
    expect(bodies).toHaveLength(3);
    expect(bodies[0]).toMatch(/^Step 1: .*Until Enough pieces/);
    expect(bodies[0].match(/Until Enough pieces/g)).toHaveLength(1);
    expect(bodies[1]).toMatch(/^Step 2: Wait/);
    expect(bodies[2]).toMatch(/^Step 3: Wait/);
  });

  it('joins only the route that falls through and names the shared continuation', () => {
    const { closings, html } = panel([decision('d', [end('stop')], [path('p', 'b')], { thenLabel: 'Full', elseLabel: 'Keep collecting' }), path('after', 'c')]);
    expect(closings).toEqual(['Only Keep collecting continues to Return path']);
    expect(html).not.toMatch(/Both routes|rejoin/);
    // The terminal route says where it goes; the empty-or-continuing one does not pretend to stop.
    expect(html).toMatch(/rt-brcount">1 step · ends routine</);
    expect(html).toMatch(/rt-brcount">1 step</);
    // The preview choice is its own radio per lane, one group per branch; the header text is never a preview claim.
    expect(html).toMatch(/<input type="radio" class="rt-brprev rt-radio" name="rt-preview-d" tabindex="-1" aria-label="Preview Full route" title="Preview this route" checked=""/);
    expect(html).toMatch(/<input type="radio" class="rt-brprev rt-radio" name="rt-preview-d" tabindex="-1" aria-label="Preview Keep collecting route" title="Preview this route"\/>/);
    expect(html).not.toContain('Previewing');
    expect(html).not.toMatch(/role="radio"/);
  });

  it('says no route continues when every route is terminal, and later steps stay marked unreachable', () => {
    const { closings, html } = panel([decision('d', [end('stop')], [end('stop2')]), path('after', 'c')]);
    expect(closings).toEqual(['No route continues; every route ends the routine']);
    expect(html).toMatch(/data-id="after"[\s\S]*?rt-step-meta muted">This step cannot be reached\./);
  });

  it('names both routes and the end of the routine or pass when the branch is last', () => {
    expect(panel([decision('d', [], [path('p', 'a')])]).closings).toEqual(['Both routes finish the routine']);
    expect(panel([repeat('loop', [decision('d', [path('p', 'a')], [])])]).closings[0]).toBe('Both routes finish the pass');
  });

  it('suppresses the loop-back when no pass can complete, keeping a nested Exit distinct', () => {
    const always = panel([repeat('loop', [path('p', 'a'), end('exit', 'repeat')]), path('after', 'c')]);
    expect(always.closings).toEqual(['Never loops back; the first pass always leaves the repeat']);
    expect(always.plain).not.toContain('Back to the top');
    expect(always.html).toMatch(/data-id="exit"[\s\S]*?rt-step-meta">Leaves the repeat and continues to “Return path”</);

    const mixed = panel([repeat('loop', [decision('d', [end('exit', 'repeat')], [end('stop')])])]);
    expect(mixed.closings).toContain('Never loops back; the first pass always ends the routine or leaves the repeat');
    expect(mixed.closings).toContain('No route continues; every route ends the routine or leaves the repeat');
  });

  it('runs a one-pass repeat once without promising a loop, with or without a stop check', () => {
    for (const until of [undefined, { source: 'condition', conditionId: 'full' }]) {
      const { closings, html } = panel([repeat('once', [wait('w')], { times: 1, until })], {}, null);
      expect(closings).toEqual(['Runs once, then continues']);
      expect(html).not.toContain('Back to the top');
    }
  });

  it('identifies a missing stop condition without presenting its internal ID as valid', () => {
    const { closings } = panel([repeat('loop', [wait('w')], { until: { source: 'condition', conditionId: 'gone' } })], {}, null);
    expect(closings[0]).toContain('until the saved condition (unavailable)');
    expect(closings[0]).not.toContain('gone');
  });

  it('loops back until the stop rule, with the preview pass choice kept separate from authored flow', () => {
    // A timed body gives a complete trace, so the chosen preview pass count is known.
    const { closings, html } = panel([repeat('loop', [wait('w')], { until: { source: 'condition', conditionId: 'full' } })], {}, null);
    expect(closings).toEqual(['Back to the top until Enough pieces · up to 3 passes · previewing 1']);
    expect(html).toMatch(/rt-step-kind">Until Enough pieces<\/span><span class="rt-step-meta">Checked after each pass</);
    expect(panel([repeat('loop', [path('p', 'a')])]).closings).toEqual(['Back to the top · 3 passes']);
  });
});

describe('routine flow insertion and empty states', () => {
  it('keeps one root Add row as a direct list child and labels destinations for assistive technology', () => {
    const { html } = panel([decision('d', [], []), path('after', 'c')], {});
    expect(html).toMatch(/<div class="rt-list"[^>]*>[\s\S]*<div class="rt-addwrap" data-list="\{&quot;kind&quot;:&quot;root&quot;\}"/);
    expect(html).toContain('aria-label="Add step to the True route"');
    expect(html).toContain('aria-label="Add step at the end"');
  });

  it('opens an empty routine on its first step’s slot, in place, without an empty-state explanation', () => {
    const empty = (paths_, catalog_) => renderToStaticMarkup(React.createElement(RoutinePanel, {
      routine: { id: 'r', name: 'R', nodes: [] }, run: AUTO.buildRun({ nodes: [] }, [], {}, {}), paths: paths_, running: false, acq: { outcomes: {} }, catalog: catalog_ }));
    const ready = empty(paths, catalog);
    // The first step's slot sits where step 1 goes: Path and Command, then the routine's own steps, with no library open.
    expect(ready).toMatch(/<div class="rt-list rt-empty"[^>]*><div class="rt-addwrap empty open" data-list="\{&quot;kind&quot;:&quot;root&quot;\}"[^>]*><div class="rt-slot first" role="toolbar" aria-label="Add the first step"/);
    expect([...ready.matchAll(/data-action="([^"]+)"/g)].map((match) => match[1])).toEqual(['path', 'command', 'driveCommand', 'generateAndFollow', 'wait', 'repeat', 'group:parallel', 'group:sequential', 'end']);
    expect(ready).toMatch(/data-action="path" tabindex="0" class="rt-slot-src" aria-pressed="false"/);
    expect(ready).not.toContain('rt-source');
    expect(text(ready)).not.toMatch(/No steps yet|Steps run top to bottom|Add first step/);
    expect(ready).toMatch(/class="sr-only">First step of the routine</);
    // The first step's slot has no Cancel; it is always there.
    expect(ready).not.toContain('rt-slot-x');
    // Without paths or robot code both sources stay offered (each library says why it is empty), and Wait stays available.
    const bare = empty([], null);
    expect([...bare.matchAll(/data-action="([^"]+)"/g)].map((match) => match[1]).slice(0, 2)).toEqual(['path', 'command']);
    expect(text(bare)).toContain('Wait');
  });

  it('flags missing catalog entries in Add without hiding local authoring', () => {
    const items = addMenuSteps({ nodes: [] }, { list: { kind: 'root' } }, null);
    expect(items.find((item) => item.kind === 'command')).toMatchObject({ meta: 'Link robot code to list commands', group: 'steps' });
    expect(items.find((item) => item.kind === 'command').command).toBeUndefined();
    expect(items.find((item) => item.kind === 'decision')).toBeUndefined();
    expect(items.find((item) => item.kind === 'wait').disabled).toBeFalsy();
    expect(addMenuSteps({ nodes: [] }, { list: { kind: 'root' } }, catalog).some((item) => item.kind === 'decision')).toBe(false);
  });
});

describe('unsupported saved steps are described, not promoted', () => {
  it('labels legacy categories as ignored by the preview while keeping removal-only editing', () => {
    const { html } = panel([{ id: 'legacy', type: 'function', cat: 'velocity', scale: 0.5 }]);
    expect(html).toMatch(/rt-step-meta warn">Legacy velocity step · ignored by the preview</);
    const inspector = renderToStaticMarkup(React.createElement(StepInspector, { node: { id: 'legacy', type: 'function', cat: 'terminate' }, acq: {} }));
    expect(inspector).toContain('The preview ignores it and it has no robot contract.');
    expect(inspector).toContain('Remove unsupported step');
    expect(inspector).not.toContain('<input');
  });

  it('describes a legacy generate preview as a timed saved reference, not live generation or an ignored step', () => {
    const project = createDemoProject();
    const node = { id: 'legacy-ref', type: 'function', cat: 'generate', funcRef: 'GeneratePath', preview: project.paths[0] };
    const routine = { id: 'r', name: 'R', nodes: [node] };
    const run = AUTO.buildRun(routine, project.paths, project.robot, {});
    expect(run.segs[0]).toMatchObject({ kind: 'gen', label: 'Saved reference: ' + project.paths[0].name });
    expect(run.segs[0].t1).toBeGreaterThan(run.segs[0].t0);
    const { plain } = panel([node], { run });
    expect(plain).toContain('Legacy generate step · preview plays its saved reference path');
    expect(plain).not.toContain('ignored by the preview');
    const markup = renderToStaticMarkup(React.createElement(StepInspector, { node, routine, paths, acq: {}, run, robotProject: { catalog } }));
    const inspector = text(markup);
    expect(inspector).toContain('Plays the saved preview path. Runtime generation is unavailable.');
    // The footer shows a short Delete; its accessible name says exactly what goes.
    expect(markup).toMatch(/class="ctxinsp-foot"><button class="delbtn" type="button" aria-label="Remove unsupported step"[^>]*>.*Delete step<\/button>/);
    expect(inspector).not.toContain('The preview ignores it');
  });

  it('offers Link start only when both sides of a preview jump are authored path references', () => {
    const from = path('from', 'a'), to = path('to', 'b');
    const issue = { code: 'reference-discontinuity', severity: 'warning', fromNodeId: 'from', nodeId: 'to',
      fromPathId: 'a', toPathId: 'b', size: 'large', distanceM: 1, headingRad: 0 };
    const legacy = (step) => ({ ...step, type: 'function', cat: 'generate', preview: paths.find((p) => p.id === step.ref) });
    const inspector = (first, second) => renderToStaticMarkup(React.createElement(StepInspector, {
      node: second, paths: paths.map((p) => ({ ...p, waypoints: [{}, {}] })), routine: { id: 'r', nodes: [first, second] }, acq: { linkStart() {} }, run: { issues: [issue] },
    }));
    expect(inspector(from, to)).toContain('Link start to step 1');
    expect(inspector(legacy(from), to)).not.toContain('Link start');
    expect(inspector(from, legacy(to))).not.toContain('Link start');
  });

  it('keeps the saved command ID as the default name for an unavailable command', () => {
    const node = { id: 'missing', type: 'function', cat: 'command', title: 'Team name', titleIsCustom: true,
      invocation: { commandId: 'saved-id', arguments: {} } };
    const html = renderToStaticMarkup(React.createElement(StepInspector, { node, paths, acq: {}, robotProject: { catalog } }));
    expect(html).toContain('placeholder="saved-id"');
  });

  it('describes a typed generated trajectory as an unsupported saved definition', () => {
    const node = { id: 'dynamic', type: 'generatedTrajectory', generatorId: 'drive', arguments: {}, fallback: { type: 'safeStop' } };
    const { plain } = panel([node]);
    expect(plain).toContain('Unsupported saved definition · Bordeaux cannot generate or preview it');
    const inspector = text(renderToStaticMarkup(React.createElement(StepInspector, { node, routine: { nodes: [node] }, paths: [], acq: {}, run: { segs: [] }, robotProject: { catalog } })));
    expect(inspector).toContain('Not supported');
    expect(inspector).toContain('Preview and robot execution are unavailable.');
    expect(inspector).toContain('Saved fallback: safe stop');
    expect(`${plain} ${inspector}`).not.toMatch(/validated|Generated on the robot/);
  });
});

describe('preview boundary is stated once', () => {
  it('drops the per-step preview banner from the inspector', () => {
    const node = repeat('loop', [path('p', 'a')]);
    const html = renderToStaticMarkup(React.createElement(StepInspector, { node, routine: { nodes: [node] }, paths, acq: { outcomes: {}, passes: {} }, run: { segs: [] }, robotProject: { catalog } }));
    expect(html).not.toContain('Preview only');
    expect(html).not.toContain('rt-insp-support');
  });

  it('keeps the preview boundary to a closed two-sentence help popover', () => {
    const routine = { id: 'r', name: 'R', nodes: [repeat('routine_node_7f0c', [wait('w')], { until: { source: 'condition', conditionId: 'full' } })] };
    const run = AUTO.buildRun(routine, [], {}, {}, 'profiledSpline', catalog, undefined, { repeatPasses: { routine_node_7f0c: 2 } });
    // The trigger ends the transport row (RoutineViewTools), not a header row; it keeps a stable controlled
    // region, and the native popover starts closed.
    expect(renderToStaticMarkup(React.createElement(RoutineWorkspace, { routine, run, flow: null, field: null, transport: null, status: null }))).not.toMatch(/<header|routine-preview-notes/);
    const workspace = renderToStaticMarkup(React.createElement(RoutineViewTools, { robot: null, run }));
    expect(workspace).toMatch(/<button type="button" class="rt-tp-btn routine-workspace-about" popovertarget="routine-preview-notes" aria-expanded="false" aria-controls="routine-preview-notes" aria-label="About preview" title="About preview">/);
    expect(workspace).toMatch(/<div id="routine-preview-notes" class="routine-preview-help" popover="auto" role="note" aria-label="About the local preview"><p>[^<]+<\/p><\/div>/);
    const help = text(workspace.match(/<div id="routine-preview-notes"[^>]*>([\s\S]*?)<\/div>/)[1]);
    expect(help).toBe(PREVIEW_HELP);
    expect(help.split(/(?<=[.!?])\s+/)).toHaveLength(2);
    expect(help).toContain('commands and conditions do not run');
    expect(help).toContain('Push routine uploads a file; robot code validates it before execution.');
    // No assumptions list, per-repeat pass counts, internal IDs or repeated save/pose disclaimers.
    expect(workspace).not.toMatch(/<ul|<li/);
    expect(help).not.toMatch(/routine_node_7f0c|previews 2 passes|Saving|Poses|Untimed/);
  });

  it('names the workspace accessibly without repeating the library title in its header', () => {
    const name = 'Collect until full, choose a route, then return to the alliance zone along the protected crossing';
    const workspace = renderToStaticMarkup(React.createElement(RoutineWorkspace, { routine: { id: 'r', name, nodes: [] }, flow: null, field: null, transport: null, status: null }));
    expect(workspace).toContain('aria-label="Routine workspace: ' + name + '"');
    expect(workspace).not.toContain('routine-workspace-title');
    expect(workspace).not.toContain('<header');
  });

  it('shows the field over the flow for every routine, without a view switch, and playback once it has a step', () => {
    const render = (nodes) => renderToStaticMarkup(React.createElement(RoutineWorkspace, { routine: { id: 'r', name: 'R', nodes }, flow: 'FLOW', field: 'FIELD', transport: 'TRANSPORT', status: null }));
    const empty = render([]), filled = render([path('p', 'a')]);
    for (const html of [empty, filled]) {
      expect(html).not.toContain('routine-workspace-views');
      expect(html).not.toContain('Field preview<');
      expect(html).toMatch(/aria-label="Routine field preview">FIELD<[\s\S]*aria-label="Routine flow">FLOW</);
      // About preview ends the transport row (RoutineViewTools), so the field starts at the top.
      expect(html).not.toContain('aria-label="About preview"');
    }
    expect(empty).not.toContain('TRANSPORT');
    expect(empty).not.toContain('Local preview');
    expect(filled).toContain('TRANSPORT');
  });

  it('counts untimed steps as not counted rather than as zero-time commands', () => {
    const routine = { nodes: [{ id: 'cmd', type: 'function', cat: 'command', invocation: { commandId: 'x', arguments: {} } }] };
    const run = AUTO.buildRun(routine, [], {}, {});
    const html = text(renderToStaticMarkup(React.createElement(RoutineTransport, { run, time: 0, playing: false, running: false, controls: {} })));
    // Time reads like the Paths transport: elapsed / total, without a redundant label.
    expect(html).toContain('0.00 / 0.00 s');
    // The flow's summary line states what the total leaves out; the transport does not repeat it.
    expect(html).not.toContain('untimed');
    const summary = renderToStaticMarkup(React.createElement(RoutineSummary, { run }));
    // With nothing timed, the total reads "Untimed" like the routine's library row.
    expect(summary).toContain('<span class="rt-summary-total">Untimed</span>');
    expect(summary).toContain('<span class="rt-summary-full">1 untimed step not counted</span>');
    expect(summary).toContain('<span class="rt-summary-short" aria-hidden="true">1 untimed</span>');
    expect(summary).toMatch(/title="Untimed preview\n1 untimed step not counted\nA Runs for in a command’s power estimate times an untimed command."/);
    // While planning, the line keeps its place empty, so the rows below do not move when the preview arrives.
    expect(renderToStaticMarkup(React.createElement(RoutineSummary, { run: { ...run, blocked: true } }))).toBe('<div class="rt-summary" aria-hidden="true"></div>');
  });
});
