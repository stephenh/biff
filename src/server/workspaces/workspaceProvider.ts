import type { GitWorkingTree, LocalSnapshot, WorkingCopy } from "../../shared/types";

export interface SnapshotContents {
  oldFile: { name: string; contents: string };
  newFile: { name: string; contents: string };
}

/** Source operations use registered workspaces; review state always belongs to the server. */
export interface WorkspaceProvider {
  revisionSnapshot(workspace: WorkingCopy, revision: string): Promise<LocalSnapshot>;
  bookmarkSnapshot(
    workspace: WorkingCopy,
    bookmark?: string,
    changes?: string,
    baseOverride?: string,
    followWorkingCopy?: boolean,
  ): Promise<LocalSnapshot>;
  contents(
    workspace: WorkingCopy,
    commit: string,
    path: string,
    base?: string,
    workingTree?: GitWorkingTree,
  ): Promise<SnapshotContents>;
}
