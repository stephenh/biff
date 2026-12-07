import type { ReviewIdentity } from "./progress/hunkProgress";
import type { HunkIdentity } from "./diffs/hunkIdentity";

/**
 * A `reviews.id`: one logical review, which procedures look up once from the alias a request names.
 *
 * Branded so a caller cannot pass an alias such as `owner/name/12` where an ID belongs.
 */
export type ReviewId = string & { readonly reviewId: unique symbol };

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
  changes?: string;
  baseOverride?: string;
  /** The last part of the local review's alias, `jj/<workingCopy>/<reviewKey>`. */
  reviewKey?: string;
  identity?: ReviewIdentity;
  followWorkingCopy?: boolean;
  workingTree?: GitWorkingTree;
}
export interface PullRequestSummary {
  number: number;
  title: string;
  url: string;
  repository: { nameWithOwner: string };
  author: { login: string };
  isDraft: boolean;
  updatedAt: string;
  createdAt?: string;
}
export interface PullRequest {
  updated_at?: string;
  created_at?: string;
  changed_files?: number;
  number: number;
  title: string;
  body: string;
  html_url: string;
  state: string;
  draft: boolean;
  user: { login: string };
  head: { sha: string; ref: string };
  base: { sha: string; ref: string };
}
export interface Commit {
  sha: string;
  commit: { message: string; author: { name: string; date: string } };
}
export interface PullRequestDiff {
  reconciliation?: boolean;
  pr: PullRequest;
  commits: Commit[];
  patch: string;
  commit: string;
}
/** A PR's review and CI status for its current head, as Biff saved it from GitHub. */
export interface PullRequestStatus {
  head: string;
  reviewDecision: string;
  /**
   * Each reviewer whose latest decision approves, from Biff's saved reviews.
   *
   * GitHub's status read leaves it out; `queryPullRequestStatus` adds it.
   */
  approvers?: string[];
  changeRequesters?: string[];
  checks: string;
  reviewRequested?: boolean;
  /** When GitHub last requested the viewer's review, in epoch ms, while that request is outstanding. */
  reviewRequestedAt?: number;
  viewerHasApproved?: boolean;
  viewerRequestedChanges?: boolean;
  viewerReReviewRequested?: boolean;
  viewerNewChanges?: boolean;
  newChangesVersion?: number;
  previousReviewState?: string;
}
export interface FailedCheck {
  name: string;
  url: string;
}
export interface StackPosition {
  position: number;
  total: number;
  pulls: { number: number; title: string; progress?: { reviewed: number; total: number } }[];
}
export type FileViewedState = "VIEWED" | "UNVIEWED" | "DISMISSED";
export interface MentionUser {
  login: string;
  name: string | null;
}
/** A PR comment, line comment or review, as GitHub's REST API returns it, plus Biff's fields. */
export interface GitHubComment {
  /** Browser-only publication identity and feedback; not evidence of a GitHub acknowledgement. */
  id: number;
  body: string;
  user: { login: string; type?: string };
  html_url: string;
  created_at?: string;
  submitted_at?: string;
  state?: string;
  path?: string;
  line?: number | null;
  original_line?: number;
  side?: "LEFT" | "RIGHT";
  in_reply_to_id?: number;
  commit_id?: string;
  original_commit_id?: string;
  pull_request_review_id?: number;
  diff_hunk?: string;
  biffAttachment?: CommentAttachment;
  /** Personal Biff state for top-level PR comments; never written to GitHub. */
  biffResolved?: boolean;
  reviewThread?: { id: string; resolved: boolean; canResolve: boolean; canReopen: boolean };
}
export interface Conversation {
  commentReads?: string[];
  viewer?: string;
  comments: GitHubComment[];
  inline: GitHubComment[];
  reviews: GitHubComment[];
}
/**
 * A PR resource's refresh state: when its saved copy was last refreshed, whether a refresh is
 * running, and the last refresh error.
 *
 * A missing snapshot is loading, not an authoritative empty PR or discussion.
 */
export interface RefreshState {
  updatedAt: number | null;
  refreshing: boolean;
  error?: string;
}
/** A saved PR projection plus its refresh state; `data` is absent until the first GitHub read commits. */
export interface CachedRead<T> {
  data?: T;
  sync: RefreshState;
}
export interface ReviewLine {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
}
export interface CommentAttachment extends ReviewLine {
  commitId: string;
  baseCommitId: string;
  matched: boolean;
}
export interface CommentHunkAnchor {
  hunk: HunkIdentity;
  offset: number;
  text: string;
  lineCount?: number;
}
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
  event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
  body: string;
  commitId: string;
  baseCommitId?: string;
  comments: PendingComment[];
}
