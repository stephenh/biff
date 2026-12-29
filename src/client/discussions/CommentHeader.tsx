import { useId, type ReactElement, type ReactNode } from "react";
import type { ReviewLine } from "../../shared/discussions/discussion";
import { ModalHeader } from "../ui/ModalHeader";
import { threadShortcuts } from "./CommentMessages";
import type { LineThread, ThreadMarker } from "./lineComments";

/**
 * Keep the location in the comments browser and mobile header.
 *
 * Inline dialogs sit directly beside the code, so the dialog description supplies the location.
 */
export function CommentHeader(props: {
  line: ReviewLine;
  status?: ReactNode;
  /** The open thread, or undefined for a new comment. The dialog's help lists the thread's keys. */
  thread?: LineThread;
  busy: boolean;
  outdated?: boolean;
  moved?: boolean;
  embedded?: boolean;
  docked?: boolean;
  reviewWide?: boolean;
  hideLine?: boolean;
  /** The keys the dialog's header claims; an embedded thread's outer dialog claims them instead. */
  activityKeys: readonly (string | undefined)[];
  onClose(): void;
}): ReactElement {
  const location = (
    <span className="comment-location">
      <span title={props.line.path}>{props.line.path}</span>
      {!props.hideLine && (
        <span className="comment-coordinate">
          :L{props.line.line}
          {props.line.side === "LEFT" ? " · old" : ""}
        </span>
      )}
    </span>
  );
  const heading = (
    <span className="comment-heading">
      {props.embedded || props.docked ? location : <span>Comment</span>}
      {props.status}
      {props.outdated && <span className="comment-outdated">Outdated snapshot</span>}
    </span>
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
        {heading}
      </div>
    );

  return (
    <div className="comment-header">
      <ModalHeader
        title={heading}
        titleId="comment-overlay-title"
        actions={props.moved && <MovedTag />}
        closeLabel="Close comment thread"
        closeDisabled={props.busy}
        activityKeys={props.activityKeys}
        onClose={props.onClose}
        shortcuts={[
          ...threadShortcuts(props.thread, props.busy),
          ...(!props.busy ? [{ keys: "Escape", description: "Close" }] : []),
        ]}
      />
    </div>
  );
}

/** Pair the diff marker with the comment's publication status. */
export function CommentBadge(props: {
  type: ThreadMarker["type"];
  flavor?: ThreadMarker["flavor"];
  url?: string;
}): ReactElement {
  const badge = {
    ai: { label: "AI", title: "Private to Biff. Not posted to GitHub." },
    draft: { label: "Pending review", title: "Included when you submit your review" },
    local: { label: "Local", title: "Not published to GitHub" },
    github: { label: "GitHub", title: "Published on GitHub" },
  }[props.type];
  return (
    <span
      className="comment-visibility"
      data-thread-type={props.type}
      data-flavor={props.flavor}
      title={badge.title}
    >
      {props.url ? (
        <a href={props.url} target="_blank" rel="noreferrer">
          {badge.label}
        </a>
      ) : (
        badge.label
      )}
    </span>
  );
}

/** Tapping or activating Moved offers the same explanation as hovering. */
export function MovedTag(): ReactElement {
  const id = useId();
  const explanation =
    "This thread moved with the code. Earlier answers may refer to an older revision.";
  return (
    <>
      <span id={id} className="comment-moved-explanation" popover="auto">
        {explanation}
      </span>
      <button type="button" className="comment-moved" title={explanation} popoverTarget={id}>
        Moved
      </button>
    </>
  );
}
