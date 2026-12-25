import type { ReactNode } from "react";

/**
 * The bottom bar with a review's actions, for readers without a keyboard.
 *
 * The large buttons match the `p`, `Space`, `n` and `c` keys, except that Undo has no key. Approve
 * also checks that the hunk is on screen (see `toggleHunkApproval`). The keys keep working if the
 * reader attaches a keyboard.
 */
export function TouchControls(props: {
  /** The file controls, such as Find. With a mouse, they sit in the top bar instead. */
  fileTools: ReactNode;
  /** Absent when the diff doesn't save progress, such as one commit of a PR. */
  approval?: {
    /** The current hunk is already reviewed, so the button takes the approval back. */
    approved: boolean;
    disabled: boolean;
    onToggle(): void;
  };
  /** Whether the arrows skip reviewed hunks, as they do once saved progress has loaded. */
  skipsReviewed: boolean;
  /** Absent when the diff takes no comments. */
  onComment?(): void;
  onMoveHunk(direction: 1 | -1): void;
}) {
  // The mobile reader uses the same symbols: « » skip reviewed hunks, and ‹ › include them.
  const hunk = props.skipsReviewed ? "unreviewed hunk" : "hunk";
  const [previous, next] = props.skipsReviewed ? ["«", "»"] : ["‹", "›"];
  return (
    <nav className="touch-controls" aria-label="Touch controls">
      {props.fileTools}
      <button
        type="button"
        className="touch-arrow"
        aria-label={`Previous ${hunk}`}
        onClick={() => props.onMoveHunk(-1)}
      >
        {previous}
      </button>
      {props.approval && (
        <button
          type="button"
          className={props.approval.approved ? "touch-action" : "touch-action primary"}
          aria-label={props.approval.approved ? "Undo hunk approval" : "Approve hunk"}
          disabled={props.approval.disabled}
          onClick={props.approval.onToggle}
        >
          {props.approval.approved ? "Undo" : "Approve"}
        </button>
      )}
      <button
        type="button"
        className="touch-arrow"
        aria-label={`Next ${hunk}`}
        onClick={() => props.onMoveHunk(1)}
      >
        {next}
      </button>
      {props.onComment && (
        <button
          type="button"
          className="touch-action"
          aria-label="Comment on selected line"
          onClick={props.onComment}
        >
          Comment
        </button>
      )}
    </nav>
  );
}
