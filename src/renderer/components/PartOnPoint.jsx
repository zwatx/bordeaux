import * as React from 'react';
import { robotParts } from '../../core/robotParts';
import { UI } from './ui';

const h = React.createElement;

/** What a waypoint's point can have on it: nothing to choose unless the robot has a part or the waypoint names one. */
export function partChoices(waypoint, robot) {
  const parts = robotParts(robot), place = waypoint.place;
  if (!parts.length && !place) return null;
  const missing = Boolean(place) && !parts.some((part) => part.id === place.part);
  return {
    missing,
    items: [{ value: '', label: 'Center' }, ...parts.map((part) => ({ value: part.id, label: part.name })),
      ...(missing ? [{ value: place.part, label: 'Missing part' }] : [])],
  };
}

/** Picks which part of the robot a waypoint puts on its point. */
export function PartOnPoint({ id, waypoint, choices, onChange }) {
  return h(UI.Dropdown, { id, ariaLabel: 'On this point', compact: true, value: waypoint.place?.part ?? '', items: choices.items,
    onChange: (part) => onChange(part || null) });
}
