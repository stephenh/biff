import type { ReviewIdentity } from "./progress";
import type { CommentHunkAnchor, ReviewLine } from "./types";

export interface Discussion {
  identity: ReviewIdentity;
  version: number;
  threads: ReviewThread[];
  publicationError?: string;
  commentReads?: string[];
}

export interface ReviewMessage {
  id: string;
  author: "user" | "agent";
  body: string;
  createdAt: string;
  sequence: number;
  published?: { pr: string; id: number; url: string; publishedAt: string };
  publicationPending?: boolean;
  login?: string;
}

export interface ReviewThread {
  id: string;
  kind?: "review" | "github";
  discarded?: boolean;
  forkedFrom?: string;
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
  humanSequence: number;
  messages: ReviewMessage[];
}
