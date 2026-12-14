import type { ReviewIdentity } from "../reviews/reviews";

export interface WorkingCopy {
  id: string;
  name: string;
  path: string;
  vcs?: "git" | "jj";
}
export interface Revision {
  /** Live Git selections use a worktree: freshness token, not a Git object ID. */
  commit_id: string;
  /** JJ change ID, Git commit ID, or the working-tree progress key. */
  change_id: string;
  description: string;
  author: { name: string; email: string; timestamp: string };
}
export interface GitFileStamp {
  mtimeMs: number;
  size: number;
}
/** Freshness stamps for live Git reads, not retained versions of working-tree files. */
export interface GitWorkingTree {
  head?: string;
  branch: string;
  index: GitFileStamp | null;
  base?: string;
  files: Record<
    string,
    { stamp: GitFileStamp | null; oldPath: string; added: boolean; deleted: boolean }
  >;
}
export interface LocalSnapshot {
  snapshotId?: string;
  workingCopy: WorkingCopy;
  revisions: Revision[];
  selected: Revision;
  patch: string;
  bookmark?: string;
  bookmarks?: string[];
  base?: Revision;
  baseLabel?: string;
  tip?: Revision;
  bookmarkTip?: Revision;
  /** The commit ID of the parent Biff can also match to a PR head when JJ leaves @ empty. */
  emptyWorkingCopyParent?: string;
  changes?: string;
  baseOverride?: string;
  /** The last part of the local review's alias, `jj/<workingCopy>/<reviewKey>`. */
  reviewKey?: string;
  identity?: ReviewIdentity;
  followWorkingCopy?: boolean;
  /** Whether the selected diff shows the working copy itself, rather than a saved revision. */
  isWorkingCopy?: boolean;
  workingTree?: GitWorkingTree;
}

/** A working-copy text file as it is on disk, with the hash a later write must present. */
export interface WorkingFile {
  contents: string;
  hash: string;
}

/** What a write did: it saved the file, or it wrote nothing because the file on disk had changed. */
export type WorkingFileWrite =
  | { saved: true; hash: string }
  | { saved: false; current: WorkingFile };
