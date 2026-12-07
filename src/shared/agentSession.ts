import type { LocalSnapshot } from "./workingCopies/workingCopies";
import type { ReviewThread } from "./discussions/discussion";
import type { ReviewId } from "./reviews/reviews";

/** An agent session as `biff review` prints it and the browser follows it. */
export interface AgentSession {
  id: string;
  agentSession: string;
  snapshot: LocalSnapshot;
  /** The discussion version of the reader's last change to the review, which the agent acknowledges. */
  humanChangeVersion: number;
  /**
   * The `humanChangeVersion` the agent has handled. Threads the reader changed since then are new
   * feedback.
   */
  acknowledged: number;
  updatedAt: string;
  finished: boolean;
  /** The review's Biff threads, or the threads the session finished with. */
  threads: ReviewThread[];
  /** The review whose discussion this session shares: its bookmark's review, or one of its own for a single commit. */
  reviewId: ReviewId;
}
