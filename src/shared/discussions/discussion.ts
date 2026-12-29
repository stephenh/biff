import type { ReviewIdentity } from "../reviews/reviews";
import type { HunkIdentity } from "../diffs/hunkIdentity";

export interface Discussion {
  /** Absent until the review exists: reading a discussion never creates its review. */
  identity?: ReviewIdentity;
  version: number;
  threads: ReviewThread[];
  commentReads?: string[];
  /**
   * Whether a coding agent receives each Biff comment as soon as the reader posts it. It can change
   * without a new `version`.
   */
  agentAttached: boolean;
}

export interface ReviewMessage {
  id: string;
  /**
   * Who wrote the message: a person, or a coding agent.
   *
   * `"user"` covers every person: the reader, and anyone whose GitHub comment Biff imported.
   * `login` tells them apart: a person's message without a `login`, or with the viewer's login,
   * is the reader's.
   */
  author: "user" | "agent";
  body: string;
  createdAt: string;
  sequence: number;
  published?: { pr: string; id: number; url: string; publishedAt: string };
  login?: string;
}

/** The latest attempt to answer a question. Retrying keeps the question and starts a new run. */
export interface AgentRun {
  id: string;
  questionId: string;
  status: "queued" | "preparing" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  answerId?: string;
  error?: string;
}

/** Only one turn can use a thread's conversation at a time. */
export function runActive(run: AgentRun): boolean {
  return run.status === "queued" || run.status === "preparing" || run.status === "running";
}

export interface ReviewThread {
  id: string;
  kind: "biff" | "pendingReview" | "github" | "insight";
  insightKind?: "question" | "tldr" | "issue";
  run?: AgentRun;
  discarded?: boolean;
  anchor: ReviewLine & {
    endLine: number;
    commitId: string;
    baseCommitId?: string;
    excerpt: string;
    fileHash?: string;
    oldPath?: string;
  };
  hunk?: CommentHunkAnchor;
  attachment?: ReviewLine & {
    endLine: number;
    commitId: string;
    baseCommitId: string;
    matched: boolean;
  };
  resolved: boolean;
  /** The discussion version of the reader's last change to this thread. */
  humanChangeVersion: number;
  messages: ReviewMessage[];
}
export interface ReviewLine {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
}

/** An unmatched thread still shows where the reader first commented. */
export function threadLocation(
  thread: ReviewThread,
): ReviewThread["anchor"] | NonNullable<ReviewThread["attachment"]> {
  return thread.attachment?.matched ? thread.attachment : thread.anchor;
}

export interface CommentHunkAnchor {
  hunk: HunkIdentity;
  offset: number;
  text: string;
  lineCount?: number;
}
