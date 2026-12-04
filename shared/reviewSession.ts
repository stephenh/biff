import type { LocalReview } from "./types";
import type { ReviewThread } from "./discussion";
import type { ReviewId } from "../server/reviewStore";

export interface ReviewSession {
  version: 1;
  id: string;
  agentSession: string;
  snapshot: LocalReview;
  sequence: number;
  humanSequence: number;
  acknowledged: number;
  updatedAt: string;
  finished: boolean;
  threads: ReviewThread[];
  /** The review whose discussion this session shares: its local review, or one of its own when it has none. */
  reviewId: ReviewId;
  commentReads?: string[];
}
