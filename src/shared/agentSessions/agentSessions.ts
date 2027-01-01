import type { LocalSnapshot } from "../workingCopies/workingCopies";
import type { ReviewThread } from "../reviews/reviewThreads";
import type { ReviewId } from "../reviews/reviews";

/**
 * The ISO time seven days ago.
 *
 * A session without activity since then no longer counts as attached, and agent hosts no longer
 * resume it. Biff deletes it when another session starts.
 */
export function sessionCutoff(): string {
  return new Date(Date.now() - 7 * 86400_000).toISOString();
}

/**
 * The prefix of an OpenCode conversation's `agentSession`, such as `opencode:ses_123`.
 *
 * The OpenCode plugin sends the reader's comments into these conversations by itself. Agents on
 * other hosts receive a comment only while they run `biff review wait`.
 */
export const openCodePrefix = "opencode:";

/** The ID of the OpenCode conversation an `agentSession` names, or undefined for other hosts. */
export function openCodeConversation(agentSession: string): string | undefined {
  if (!agentSession.startsWith(openCodePrefix)) return undefined;
  return agentSession.slice(openCodePrefix.length);
}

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
  /**
   * The review whose discussion this session shares: its PR's review, its bookmark's review, or one
   * of its own for a single commit.
   */
  reviewId: ReviewId;
  /** The alias of the review's PR, such as `acme/app/12`. It is undefined while the review has no PR. */
  pr?: string;
}

/** What an agent host needs to resume a session, without its patch and threads. */
export type SessionSummary = Pick<AgentSession, "id" | "agentSession">;
