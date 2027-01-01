import * as React from 'react';
import { UI } from './ui';
import { INTAKE_PART_ID, PART_LIMIT, PART_NAME_MAX, PART_OFFSET_M, addPart, removePart, robotParts, updatePart } from '../../core/robotParts';

const h = React.createElement;

/** Asks before removing a part that waypoints use. Escape and Cancel keep it. */
export function RemoveUsedPart({ name, uses, onKeep, onRemove }) {
  return h('span', { className: 'rp-part-confirm', role: 'group', 'aria-label': 'Delete ' + name,
    onKeyDown: (event) => { if (event.key === 'Escape') { event.stopPropagation(); onKeep(); } } },
  h('span', null, 'Used by ' + uses + (uses === 1 ? ' waypoint' : ' waypoints')),
  h('button', { type: 'button', className: 'qbtn quiet', ref: (button) => button?.focus(), onClick: onKeep }, 'Cancel'),
  h('button', { type: 'button', className: 'qbtn', onClick: onRemove }, 'Delete'));
}

/**
 * The Robot page's list of robot parts a waypoint can put on its point. The intake is listed first when the robot has
 * one; its other details stay with the agent profile. `uses` counts the waypoints that place each part, by part id.
 */
export function RobotParts({ robot, setRobot, setIntake, uses = {}, BigNum }) {
  const parts = robotParts(robot), own = robot.parts ?? [];
  const [taken, setTaken] = React.useState(null);
  const [removing, setRemoving] = React.useState(null);
  const section = React.useRef(null), errorId = React.useId();
  const write = (next) => { if (next !== robot) setRobot({ parts: next.parts }); };
  const rename = (part, raw) => {
    const name = raw.trim(), clash = parts.some((other) => other.id !== part.id && other.name.toLowerCase() === name.toLowerCase());
    setTaken(clash ? part.id : null);
    if (clash || !name) return;
    if (part.id === INTAKE_PART_ID) setIntake({ name }); else write(updatePart(robot, part.id, { name }));
  };
  const move = (part, axis, value) => {
    const centerM = { ...part.centerM, [axis]: value };
    if (part.id === INTAKE_PART_ID) setIntake({ centerM }); else write(updatePart(robot, part.id, { centerM }));
  };
  const remove = (part) => {
    setRemoving(null);
    write(removePart(robot, part.id));
    requestAnimationFrame(() => section.current?.querySelector('.rp-part-add')?.focus());
  };
  const keep = (part) => { setRemoving(null); requestAnimationFrame(() => section.current?.querySelector(`[data-remove-part="${CSS.escape(part.id)}"]`)?.focus()); };

  if (!parts.length) return h('div', { ref: section, className: 'settings-card' },
    h('div', { className: 'settings-row' },
      h('div', { className: 'settings-label' }, h('strong', null, 'No parts')),
      h('div', { className: 'settings-control' }, h('button', { type: 'button', className: 'qbtn rp-part-add', onClick: () => write(addPart(robot)) }, 'Add part'))));

  return h('div', { ref: section, className: 'settings-card rp-parts' },
    parts.map((part) => h('div', { key: part.id, className: 'rp-part', role: 'group', 'aria-label': part.name },
      h('div', { className: 'rp-part-name' },
        h(UI.DraftText, { className: 'rp-text', value: part.name, owner: part.id, maxLength: PART_NAME_MAX, 'aria-label': 'Part name', autoComplete: 'off', spellCheck: false,
          'aria-invalid': taken === part.id, 'aria-describedby': taken === part.id ? errorId : undefined, onCommit: (name) => rename(part, name) }),
        taken === part.id && h('span', { id: errorId, className: 'cmd-param-error', role: 'alert' }, 'Another part has this name.')),
      [['x', 'Forward'], ['y', 'Left']].map(([axis, label]) => h('label', { key: axis },
        h('span', null, label), h(BigNum, { label: part.name + ' ' + label.toLowerCase() + ' of center', value: part.centerM[axis], unit: 'm', ...PART_OFFSET_M, onChange: (value) => move(part, axis, value) }))),
      part.id === INTAKE_PART_ID ? h('span', { className: 'rp-part-space' })
        : removing === part.id
          ? h(RemoveUsedPart, { name: part.name, uses: uses[part.id], onKeep: () => keep(part), onRemove: () => remove(part) })
          : h('button', { type: 'button', className: 'rp-cam-action', 'data-remove-part': part.id, 'aria-label': 'Delete ' + part.name, title: 'Delete ' + part.name,
            onClick: () => uses[part.id] ? setRemoving(part.id) : remove(part) }, h(UI.Icon, { name: 'trash', size: 14 })))),
    own.length < PART_LIMIT && h('div', { className: 'settings-foot' },
      h('button', { type: 'button', className: 'qbtn quiet rp-part-add', onClick: () => write(addPart(robot)) }, 'Add part')));
}
