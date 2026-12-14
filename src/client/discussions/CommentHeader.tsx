import type { ReactNode } from "react";
import type { ReviewLine } from "../../shared/discussions/discussion";
import { ModalHeader } from "../ui/ModalHeader";
import { messageShortcuts } from "../app/shortcutDefinitions";

/**
 * Show the file and line below the dialog title or in its place on mobile.
 */
export function CommentHeader(props: {
  title: string;
  line: ReviewLine;
  status: ReactNode;
  busy: boolean;
  outdated?: boolean;
  embedded?: boolean;
  docked?: boolean;
  reviewWide?: boolean;
  hideLine?: boolean;
  /** The keys the dialog's header claims; an embedded thread's outer dialog claims them instead. */
  activityKeys: readonly (string | undefined)[];
  onClose(): void;
}) {
  const location = (
    <div className="comment-location">
      <span title={props.line.path}>{props.line.path}</span>
      {!props.hideLine && (
        <span className="comment-coordinate">
          :L{props.line.line}
          {props.line.side === "LEFT" ? " · old" : ""}
        </span>
      )}
      {props.outdated && <span className="comment-outdated">Outdated snapshot</span>}
    </div>
  );

  if (props.embedded)
    return (
      <div className="comment-header comment-header-compact">
        <button
          className="comment-back"
          disabled={props.busy}
          onClick={props.onClose}
          aria-label={`Back to ${props.reviewWide ? "review" : "file"} comments`}
        >
          ← All comments
        </button>
        {location}
      </div>
    );

  return (
    <div className="comment-header">
      <ModalHeader
        title={
          props.docked ? (
            location
          ) : (
            <>
              {props.title} {props.status}
            </>
          )
        }
        titleId="comment-overlay-title"
        closeLabel="Close comment thread"
        closeDisabled={props.busy}
        activityKeys={props.activityKeys}
        onClose={props.onClose}
        shortcuts={[
          ...(props.title !== "New comment" ? messageShortcuts : []),
          ...(!props.busy ? [{ keys: "Escape", description: "Close" }] : []),
        ]}
      />
      {!props.docked && location}
    </div>
  );
}
