import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ContextInspector } from '../src/renderer/components/ContextInspector';
import { createDemoProject } from '../src/core/project/defaults';
import { emptyCatalogFact } from '../src/renderer/lib/commandIndex';
import { PM } from '../src/renderer/lib/pathMath';

const h = React.createElement;
const closed = 'Open the selected project in LabVIEW 2026, then refresh commands.';
const unavailable = (reason) => ({ commands: [], warnings: [reason], labviewDiscovery: { inspection: { status: 'unavailable', commandCount: 0, unsupported: [], reason } } });

function render(catalog) {
  const project = createDemoProject(), doc = project.paths[0];
  doc.markers = [{ id: 'event-1', f: 0.4, name: 'Score' }];
  const derived = PM.derivePath(doc, project.robot, project.perSegmentConstraints, project.plannerId);
  return renderToStaticMarkup(h(ContextInspector, { project, doc, derived, sel: { kind: 'em', idx: 0 }, actions: {}, robot: project.robot,
    robotProject: { catalog, status: 'ready' } }));
}

describe('a linked catalog without commands', () => {
  it('names LabVIEW’s reason when the project could not be read', () => {
    const html = render(unavailable(closed));
    expect(html).toContain(closed);
    expect(html).not.toContain('No command VIs found');
  });

  it('keeps the general hint when LabVIEW was read and found no commands', () => {
    const html = render({ commands: [], warnings: [], labviewDiscovery: { inspection: { status: 'available', commandCount: 0, unsupported: [] } } });
    expect(html).toContain('No command VIs found. Check the linked project or refresh commands.');
  });

  it.each([
    [unavailable(closed), closed],
    [unavailable(''), 'fallback'],
    [{ commands: [], labviewDiscovery: { inspection: { status: 'stale', reason: 'Changed' } } }, 'fallback'],
    [{ commands: [] }, 'fallback'],
  ])('chooses the picker’s empty text', (catalog, expected) => {
    expect(emptyCatalogFact(catalog, 'fallback')).toBe(expected);
  });
});
