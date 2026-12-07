import type { AgentSession } from "../shared/agentSession";

export interface FeedbackPrompt {
  sessionID: string;
  id: string;
  delivery: "steer";
  text: string;
}

/** Deliver feedback at least once, with stable host IDs to deduplicate admission retries. */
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
      // Only advance the batch we admitted, not feedback posted while admission was in flight.
      await options.acknowledge(session.humanChangeVersion);
    }
    if (session.finished) return;
  }
}
