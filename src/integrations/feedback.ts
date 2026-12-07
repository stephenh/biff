import type { AgentSession } from "../shared/agentSession";

export interface FeedbackPrompt {
  sessionID: string;
  id: string;
  delivery: "steer";
  text: string;
}

/**
 * Send the reader's new feedback into the agent's OpenCode session, until the review finishes.
 *
 * Each batch is delivered before it is acknowledged, so a crash in between sends it again. Its
 * prompt ID comes from the session and its version, so OpenCode drops the repeat.
 */
export async function forwardFeedback(options: {
  session: AgentSession;
  signal: AbortSignal;
  read(): Promise<AgentSession>;
  acknowledge(version: number): Promise<unknown>;
  deliver(prompt: FeedbackPrompt): Promise<unknown>;
}) {
  const sessionID = options.session.agentSession.slice("opencode:".length);
  while (!options.signal.aborted) {
    const session = await options.read();
    if (session.humanChangeVersion > session.acknowledged) {
      const threads = session.threads.filter(
        (thread) => thread.humanChangeVersion > session.acknowledged,
      );
      const instructions = session.finished
        ? "The user finished the review. Stop waiting and summarize outstanding threads; posting is now closed."
        : "Read these threads as user feedback, address the requests, and reply with biff review reply. After edits, run biff review refresh. Do not repeat already-addressed message IDs.";
      await options.deliver({
        sessionID,
        id: `msg_biff_${session.id}_${session.humanChangeVersion}`,
        delivery: "steer",
        text: `Biff review ${session.id}. Push delivery is active; do not run wait or ack. ${instructions}\n${JSON.stringify({ humanChangeVersion: session.humanChangeVersion, finished: session.finished, threads })}`,
      });
      // Acknowledge the version this batch was read at, not feedback the reader added during
      // delivery.
      await options.acknowledge(session.humanChangeVersion);
    }
    if (session.finished) return;
  }
}
