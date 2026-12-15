import { useEffect, useState } from "react";
import type { AgentSession } from "../../shared/agentSession";
import { WorkingCopyReviewView } from "./WorkingCopyReview";
import { useActivity } from "../resources/activity";
import { subscribeAgentSession } from "../resources/resourceEvents";
import { trpc } from "../resources/trpc";

/**
 * Load the saved agent session and follow updates as the agent edits code and replies.
 *
 * The session supplies the snapshot to show, which the agent refreshes as it edits. Threads belong
 * to the session's review, so the page comments through that review's local discussion like any other.
 */
export function useAgentSession(id: string) {
  const [session, setSession] = useState<AgentSession>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useActivity({
    label: "Connect to collaborative review",
    loading: !session,
    error,
    retry: () => setAttempt((value) => value + 1),
  });

  useEffect(() => {
    const controller = new AbortController();
    const unsubscribe = subscribeAgentSession(
      id,
      (next) => {
        acceptSession(next);
        setError("");
      },
      () => setError("Review connection interrupted. Reconnecting…"),
    );

    trpc.agentSessions.get
      .query({ id }, { signal: controller.signal })
      .then(async (current) => {
        // Show the saved diff without waiting for the stream or a fresh working-copy capture.
        acceptSession(current);
        // Reloading the working copy picks up edits; finished sessions keep their final snapshot.
        if (!current.finished && !controller.signal.aborted) {
          acceptSession(
            await trpc.agentSessions.refresh.mutate({ id }, { signal: controller.signal }),
          );
        }
      })
      .catch((cause: Error) => {
        if (!controller.signal.aborted) setError(cause.message);
      });
    return () => {
      controller.abort();
      unsubscribe();
    };

    /** Keep a delayed HTTP answer from replacing a newer stream event; ISO times sort as text. */
    function acceptSession(next: AgentSession) {
      if (controller.signal.aborted) return;
      setSession((current) => (!current || next.updatedAt >= current.updatedAt ? next : current));
      if (next.finished) unsubscribe();
    }
  }, [id, attempt]);

  /** Capture the working copy again after the reader edits a file, as the agent's edits do. */
  function refreshAfterEdit() {
    trpc.agentSessions.refresh.mutate({ id }).then(
      (next) => {
        setSession((current) => (!current || next.updatedAt >= current.updatedAt ? next : current));
        setError("");
      },
      (cause: Error) => setError(cause.message),
    );
  }

  return { session, error, refreshAfterEdit };
}

/** Show the session inside the full working-copy viewer. */
export function WorkingCopyCollaboration(props: { id: string; workingCopyId: string }) {
  const { session, error, refreshAfterEdit } = useAgentSession(props.id);
  if (!session)
    return (
      <p className="muted">
        {error ? "Review unavailable. Open Activity to retry." : "Loading review…"}
      </p>
    );
  const snapshot = session.snapshot;
  if (snapshot.workingCopy.id !== props.workingCopyId)
    return <p role="alert">This review belongs to a different working copy.</p>;
  return (
    <WorkingCopyReviewView
      key={session.reviewId}
      id={snapshot.workingCopy.id}
      revision={snapshot.selected.change_id}
      data={snapshot}
      error={error}
      // A finished session keeps its final snapshot, so its diff stays read-only.
      onEdited={session.finished ? undefined : refreshAfterEdit}
      discussion={{ workingCopy: snapshot.workingCopy.id, id: session.reviewId }}
      controls={<span className="muted">{session.finished ? "Finished" : "Agent connected"}</span>}
    />
  );
}
