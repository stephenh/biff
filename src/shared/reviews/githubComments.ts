import type { ReviewLine } from "./reviewThreads";

/** A PR comment, line comment or review, as GitHub's REST API returns it, plus Biff's fields. */
export interface GitHubComment {
  /** GitHub's ID for the comment or review, such as the `42` in `#discussion_r42`. */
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
  /** Biff's ID for the inline thread. Publishing a draft preserves its ID. */
  biffThreadId?: string;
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
export interface CommentAttachment extends ReviewLine {
  commitId: string;
  baseCommitId: string;
  matched: boolean;
}
