import type { BordeauxProject, ProjectEditorState } from "../../core/types";

// Only main-authored link fields are reconciled; a newer explicit selection wins over an older save.
export const sameRobotLink = (a: ProjectEditorState | undefined, b: ProjectEditorState | undefined) => a?.labviewProjectPath === b?.labviewProjectPath && a?.robotProjectBookmarkId === b?.robotProjectBookmarkId;
export function withRobotLink(project: BordeauxProject, link: ProjectEditorState | undefined): BordeauxProject {
  if (sameRobotLink(project.editor, link)) return project;
  const { labviewProjectPath: _path, robotProjectBookmarkId: _bookmark, ...editor } = project.editor || {};
  return { ...project, editor: { ...editor,
    ...(link?.labviewProjectPath !== undefined ? { labviewProjectPath: link.labviewProjectPath } : {}),
    ...(link?.robotProjectBookmarkId ? { robotProjectBookmarkId: link.robotProjectBookmarkId } : {}) } };
}
export function reconcileSavedRobotLink(current: BordeauxProject, captured: BordeauxProject, canonical?: BordeauxProject): BordeauxProject {
  return canonical && sameRobotLink(current.editor, captured.editor) ? withRobotLink(current, canonical.editor) : current;
}

type RobotCodeState = { status: string; operation: string | null; error: string; notice: string; linkError?: string; kept?: Pick<RobotCodeState, "status" | "error" | "notice">; catalog: { projectName?: string } | null };

/** Choosing other robot code: what is linked now stays underneath, for a canceled or failed choice to return to. */
export function choosingRobotCode<T extends RobotCodeState>(state: T): T {
  const { error, notice } = state;
  // A choice made while the saved link was still loading replaces that load; there is nothing ready to return to.
  const status = state.status === "loading" ? "missing" : state.status;
  return { ...state, status: "loading", operation: "scan", error: "", notice: "", linkError: "", kept: state.operation === "scan" && state.kept ? state.kept : { status, error, notice } };
}
/** Returns to the robot code linked before the choice. `linkError` says why the chosen one was not used; empty when canceled. */
export function keepRobotCode<T extends RobotCodeState>(state: T, linkError = ""): T {
  return { ...state, ...state.kept, operation: null, kept: undefined, linkError };
}
/** The notice for a choice that was not used, or null. Its one visible line already says why. */
export function robotLinkNotice(state: RobotCodeState): { label: string; detail: string } | null {
  if (!state.linkError) return null;
  const reason = state.linkError.replace(/^Selected robot project: /, "");
  return state.catalog ? { label: `Robot code not changed. ${reason}`, detail: `Still linked to ${state.catalog.projectName || "the previous project"}. ${reason}` }
    : { label: `Robot code not linked. ${reason}`, detail: reason };
}
