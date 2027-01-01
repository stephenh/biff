import type { ReviewRef } from "../../shared/reviews/reviews";
import { useFollowUps } from "./useFollowUps";

/**
 * The button that flags a thread for follow-up.
 *
 * The flag stays when the thread is resolved or a reply edited.
 */
export function FollowUpButton(props: { review: ReviewRef; thread: string }) {
  const followUps = useFollowUps(props.review);
  const flagged = followUps.hasThread(props.thread);
  return (
    <button
      className={flagged ? "follow-up-active" : ""}
      aria-pressed={flagged}
      disabled={!followUps.ready}
      onClick={() => followUps.thread(props.thread, !flagged)}
    >
      {flagged ? "Clear follow-up" : "Follow up"}
    </button>
  );
}
