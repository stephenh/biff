import type { CommentHunkAnchor, ReviewLine } from "./reviewThreads";

export interface PendingComment extends ReviewLine {
  body: string;
  id?: string;
  anchor?: CommentHunkAnchor;
  commitId?: string;
  baseCommitId?: string;
  needsReanchoring?: boolean;
  reanchor?: boolean;
}
/** The reader's unsent GitHub review on a PR: its summary and line comments, saved in Biff until submitted. */
export interface PendingReview {
  commitId: string;
  body: string;
  comments: PendingComment[];
  version?: number;
  currentHead?: string;
  currentBase?: string;
}
export interface ReviewSubmission {
  /** The original draft's edit version. Older clients omit it and retries keep it. */
  version?: number;
  event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
  body: string;
  commitId: string;
  baseCommitId?: string;
  comments: PendingComment[];
}
