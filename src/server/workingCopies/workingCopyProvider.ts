import type {
  GitWorkingTree,
  LocalSnapshot,
  WorkingCopy,
} from "../../shared/workingCopies/workingCopies";

export interface SnapshotContents {
  oldFile: { name: string; contents: string };
  newFile: { name: string; contents: string };
}

/** Source operations use registered working copies; review state always belongs to the server. */
export interface WorkingCopyProvider {
  revisionSnapshot(workingCopy: WorkingCopy, revision: string): Promise<LocalSnapshot>;
  bookmarkSnapshot(
    workingCopy: WorkingCopy,
    bookmark?: string,
    changes?: string,
    baseOverride?: string,
    followWorkingCopy?: boolean,
  ): Promise<LocalSnapshot>;
  contents(
    workingCopy: WorkingCopy,
    commit: string,
    path: string,
    base?: string,
    workingTree?: GitWorkingTree,
  ): Promise<SnapshotContents>;
}
