import type { ReviewIdentity } from "../reviews/reviews";
import type { HunkIdentity } from "../diffs/hunkIdentity";

export interface Discussion {
  /** Absent until the review exists: reading a discussion never creates its review. */
  identity?: ReviewIdentity;
  version: number;
  threads: ReviewThread[];
  commentReads?: string[];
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

export interface ReviewThread {
  id: string;
  kind: "biff" | "pendingReview" | "github";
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
export interface CommentHunkAnchor {
  hunk: HunkIdentity;
  offset: number;
  text: string;
  lineCount?: number;
}
