import type { BordeauxProject } from "../core/types";
import type { BinaryBindings, BinarySelection } from "../core/export/robotBinary";
export interface BdxJob { project: BordeauxProject; selection: BinarySelection; bindings: BinaryBindings }
/** Save's job: each path succeeds or fails on its own. Push uses the all-or-nothing batch below. */
export interface BdxOutcomesJob { project: BordeauxProject; outcomesFor: string[]; bindings: BinaryBindings }
export interface BdxBatchJob { project: BordeauxProject; selections: BinarySelection[]; bindings: BinaryBindings }
