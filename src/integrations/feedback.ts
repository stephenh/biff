import {
  openCodeConversation,
  type AgentSession,
  type SessionSummary,
} from "../shared/agentSessions/agentSessions";
import { threadLocation, type ReviewThread } from "../shared/reviews/reviewThreads";

export interface FeedbackPrompt {
  sessionID: string;
  id: string;
  delivery: "steer";
  /** The instructions and threads, which only the agent reads. */
  text: string;
  /** The one line that OpenCode shows in the conversation instead of `text`. */
  description: string;
}

/**
 * Send the reader's new feedback into the agent's OpenCode session, until the review finishes.
 *
 * Each batch is delivered before it is acknowledged, so a crash in between sends it again. Its
 * prompt ID comes from the session and its version, so OpenCode drops the repeat.
 */
export async function forwardFeedback(options: {
  session: SessionSummary;
  signal: AbortSignal;
  read(): Promise<AgentSession>;
  acknowledge(version: number): Promise<unknown>;
  deliver(prompt: FeedbackPrompt): Promise<unknown>;
}) {
  const sessionID = openCodeConversation(options.session.agentSession);
  if (!sessionID) throw new Error("Biff can only forward feedback to an OpenCode conversation.");
  while (!options.signal.aborted) {
    const session = await options.read();
    if (session.humanChangeVersion > session.acknowledged) {
      const threads = session.threads.filter(
        (thread) => thread.humanChangeVersion > session.acknowledged,
      );
      // The PR page shows only pushed commits. A review of `@` can be linked to a PR too, but the
      // agent mustn't push local work the reader is still reviewing.
      const pr = session.snapshot.bookmark ? session.pr : undefined;
      const instructions = session.finished
        ? "The user finished the review. Stop waiting and summarize outstanding threads; posting is now closed."
        : `Read these threads as user feedback${pr ? ` on PR ${pr}` : ""}, address the requests, and reply with biff review reply. After edits, ${pr ? "push them to the PR, then " : ""}run biff review refresh. Do not repeat already-addressed message IDs.`;
      await options.deliver({
        sessionID,
        id: `msg_biff_${session.id}_${session.humanChangeVersion}`,
        delivery: "steer",
        text: `Biff review ${session.id}. Push delivery is active; do not run wait or ack. ${instructions}\n${JSON.stringify({ humanChangeVersion: session.humanChangeVersion, finished: session.finished, threads })}`,
        description: session.finished
          ? "Biff review finished"
          : feedbackSummary(threads, session.acknowledged),
      });
      // Acknowledge the version this batch was read at, not feedback the reader added during
      // delivery.
      await options.acknowledge(session.humanChangeVersion);
    }
    if (session.finished) return;
  }
}

/**
 * One line that tells the reader which of their comments just reached the agent.
 *
 * I.e. `Biff comment on src/books.ts:12: Rename this`.
 */
export function feedbackSummary(threads: ReviewThread[], acknowledged: number): string {
  // A batch repeats each changed thread in full, so count only the messages that are new to the agent.
  const comments = threads
    .flatMap((thread) => thread.messages.map((message) => ({ thread, message })))
    .filter((entry) => entry.message.author === "user" && entry.message.sequence > acknowledged)
    .sort((a, b) => a.message.sequence - b.message.sequence);
  const latest = comments.at(-1);
  // The reader can also resolve a thread or delete a comment, which sends the agent no new text.
  if (!latest) return "Biff threads updated";

  const { path, line } = threadLocation(latest.thread);
  const count = comments.length > 1 ? `${comments.length} Biff comments, latest` : "Biff comment";
  // OpenCode shows a single line, so join a comment's lines.
  return `${count} on ${path}:${line}: ${latest.message.body.replace(/\s+/g, " ").trim()}`;
}
