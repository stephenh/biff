import type { LocalReview } from "./types";
import type { ReviewThread } from "./discussions/discussion";
import type { ReviewId } from "../server/reviews/reviewStore";

/** An agent session as `biff review` prints it and the browser follows it. */
export interface ReviewSession {
  version: 1;
  id: string;
  agentSession: string;
  snapshot: LocalReview;
  /** The discussion version of the reader's last change to the review, which the agent acknowledges. */
  humanSequence: number;
  /** The `humanSequence` the agent has handled; threads stamped later are new feedback. */
  acknowledged: number;
  updatedAt: string;
  finished: boolean;
  /** The review's local threads, or the threads the session finished with. */
  threads: ReviewThread[];
  /** The review whose discussion this session shares: its bookmark's review, or one of its own for a single commit. */
  reviewId: ReviewId;
}
