import { useEffect, useRef, useState, type ReactNode } from "react";
import type { AgentSession } from "../../shared/agentSessions/agentSessions";
import type { LocalSnapshot } from "../../shared/workingCopies/workingCopies";
import { WorkingCopyReviewView } from "./WorkingCopyReview";
import { useActivity } from "../resources/activity";
import { subscribeAgentSession } from "../resources/resourceEvents";
import { trpc } from "../resources/trpc";
import { useUnsentLine } from "../reviews/localDrafts";
import { UpdateNotice } from "../ui/UpdateNotice";

/**
 * Load the saved agent session and follow updates as the agent edits code and replies.
 *
 * `session.snapshot` is the diff on screen. When the agent edits code, it stays the same until the
 * reader accepts the `update` notice. Threads belong to the session's review, so the page comments
 * through that review's local discussion like any other.
 */
export function useAgentSession(id: string) {
  const [state, setState] = useState<{ session: AgentSession; shown: LocalSnapshot }>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  // Whether the stream's next snapshot replaces the diff on screen at once. It does while the page
  // opens and while Biff captures the reader's own edit, because the reader is waiting for both.
  const following = useRef(true);
  useActivity({
    label: "Connect to collaborative review",
    loading: !state,
    error,
    retry: () => setAttempt((value) => value + 1),
  });

  useEffect(() => {
    const controller = new AbortController();
    following.current = true;
    const unsubscribe = subscribeAgentSession(
      id,
      (next) => {
        acceptSession(next, following.current);
        setError("");
      },
      () => setError("Review connection interrupted. Reconnecting…"),
    );

    trpc.agentSessions.get
      .query({ id }, { signal: controller.signal })
      .then(async (current) => {
        // Show the saved diff without waiting for the stream or a fresh working-copy capture.
        acceptSession(current, true);
        // Reloading the working copy picks up edits; finished sessions keep their final snapshot.
        if (!current.finished && !controller.signal.aborted) {
          acceptSession(
            await trpc.agentSessions.refresh.mutate({ id }, { signal: controller.signal }),
            true,
          );
        }
      })
      .catch((cause: Error) => {
        if (!controller.signal.aborted) setError(cause.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) following.current = false;
      });
    return () => {
      controller.abort();
      unsubscribe();
    };

    function acceptSession(next: AgentSession, show: boolean) {
      if (controller.signal.aborted) return;
      setState((current) => latestSession(current, next, show));
      if (next.finished) unsubscribe();
    }
  }, [id, attempt]);

  /** Capture the working copy after the reader edits a file, and show the new diff at once. */
  function refreshAfterEdit() {
    following.current = true;
    trpc.agentSessions.refresh
      .mutate({ id })
      .then(
        (next) => {
          setState((current) => latestSession(current, next, true));
          setError("");
        },
        (cause: Error) => setError(cause.message),
      )
      .finally(() => (following.current = false));
  }

  // Biff saves an unsent comment under its line number. After an update, that line can hold
  // different code, so the comment would end up on the wrong code.
  const unsent = useUnsentLine(state?.session.reviewId);
  // The agent can also change the snapshot by editing a commit message. Offer an update only when
  // the code changed.
  const update: ReactNode = state && state.session.snapshot.patch !== state.shown.patch && (
    <UpdateNotice
      name="Review update"
      label="Update available"
      description={
        unsent
          ? `Save or clear your comment on ${unsent.path}:${unsent.line} before loading the agent's changes.`
          : "Show the agent's latest changes. Your saved comments are kept."
      }
      disabled={Boolean(unsent)}
      onLoad={() =>
        setState((current) => current && { ...current, shown: current.session.snapshot })
      }
    />
  );
  return {
    session: state && { ...state.session, snapshot: state.shown },
    update,
    error,
    refreshAfterEdit,
  };
}

/**
 * The page's state after `next` arrives.
 *
 * `show` puts the newest snapshot on screen. Otherwise the reader keeps the diff they have open.
 */
function latestSession(
  current: { session: AgentSession; shown: LocalSnapshot } | undefined,
  next: AgentSession,
  show: boolean,
) {
  // A delayed HTTP answer can arrive after a newer stream event. ISO times sort as text.
  const session = current && next.updatedAt < current.session.updatedAt ? current.session : next;
  // A session can move to another review, such as after its PR closes. The old diff's commits don't
  // belong to that review, so the server would reject comments on them.
  const moved = current?.session.reviewId !== session.reviewId;
  return { session, shown: show || moved ? session.snapshot : current.shown };
}

/** Show the session inside the full working-copy viewer. */
export function WorkingCopyCollaboration(props: { id: string; workingCopyId: string }) {
  const { session, update, error, refreshAfterEdit } = useAgentSession(props.id);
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
      controls={
        <>
          {update}
          <span className="muted">{session.finished ? "Finished" : "Agent connected"}</span>
        </>
      }
    />
  );
}
