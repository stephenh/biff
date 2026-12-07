import type { ReviewIdentity } from "../progress/hunkProgress";
import type { CommentHunkAnchor, ReviewLine } from "../types";

export interface Discussion {
  /** Absent until the review exists: reading a discussion never creates its review. */
  identity?: ReviewIdentity;
  version: number;
  threads: ReviewThread[];
  commentReads?: string[];
}

export interface ReviewMessage {
  id: string;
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
