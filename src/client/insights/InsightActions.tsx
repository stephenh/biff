import { useState } from "react";
import {
  runActive,
  threadLocation,
  type AgentRun,
  type ReviewMessage,
  type ReviewThread,
} from "../../shared/discussions/discussion";
import type { PullRequestRef } from "../../server/trpc/refs";
import { usePendingReview } from "../discussions/usePendingReview";

export interface InsightControls {
  pr: PullRequestRef;
  activityKey: string;
  control(action: "cancel" | "retry"): void;
}

/** The status belongs to the attempt, so failures never appear as replies from Claude. */
export function InsightActions(props: { run: AgentRun; control: InsightControls["control"] }) {
  const run = props.run;
  if (run.status === "completed") return null;
  const active = runActive(run);
  const labels = {
    queued: "Question queued…",
    preparing: "Preparing the PR checkout…",
    running: "Claude is reviewing the code…",
    cancelled: "Question cancelled.",
    interrupted: "Biff restarted before the answer arrived.",
    failed: run.error || "Claude Code failed.",
  };
  return (
    <div className="insight-status" role="status">
      <span>{labels[run.status]}</span>
      <button onClick={() => props.control(active ? "cancel" : "retry")}>
        {active ? "Cancel" : "Retry"}
      </button>
    </div>
  );
}

interface DraftProps {
  pr: PullRequestRef;
  thread: ReviewThread;
  message: ReviewMessage;
  onClose(): void;
}

/**
 * Copy the selected passage or the whole answer into an independent editor.
 *
 * Keep the browser selection until click. A selection that spans messages must never copy
 * the reader's private question or text from a different answer.
 */
export function InsightDraft(props: DraftProps) {
  const [draft, setDraft] = useState<string>();
  if (draft !== undefined)
    return <DraftEditor {...props} text={draft} cancel={() => setDraft(undefined)} />;
  return (
    <button
      title="Copy the selected passage or this whole answer into an editable draft"
      onMouseDown={(event) => {
        if (!window.getSelection()?.isCollapsed) event.preventDefault();
      }}
      onClick={(event) => {
        const answer = event.currentTarget.closest("article")?.querySelector(".markdown-body");
        const selection = window.getSelection();
        const selected =
          selection?.rangeCount && answer?.contains(selection.getRangeAt(0).commonAncestorContainer)
            ? selection.toString().trim()
            : "";
        setDraft(selected || props.message.body);
      }}
    >
      Draft review comment
    </button>
  );
}

/** Join the existing pending review only when the reader explicitly saves the edited text. */
function DraftEditor(props: DraftProps & { text: string; cancel(): void }) {
  const { path, side, line, commitId, baseCommitId } = threadLocation(props.thread);
  const pending = usePendingReview(props.pr, commitId, baseCommitId);
  const [body, setBody] = useState(props.text);
  const stale =
    (pending.content.currentHead && pending.content.currentHead !== commitId) ||
    (pending.content.currentBase && pending.content.currentBase !== baseCommitId);

  function save() {
    pending.setContent((current) => ({
      ...current,
      comments: [...current.comments, { path, side, line, body, commitId, baseCommitId }],
    }));
    props.onClose();
  }

  return (
    <div className="comment-composer">
      <label>
        Review comment draft
        <textarea autoFocus value={body} onChange={(event) => setBody(event.target.value)} />
      </label>
      {stale && <p role="alert">The PR changed. Review the latest diff before adding a draft.</p>}
      {pending.storageError && (
        <p role="alert">
          {pending.storageError} <button onClick={pending.retryLoad}>Retry</button>
        </p>
      )}
      {body.length > 65000 && <p role="alert">Shorten the comment to 65,000 characters.</p>}
      <div className="comment-actions">
        <button
          className="primary"
          disabled={
            !pending.loaded ||
            pending.publishing ||
            Boolean(stale) ||
            !body.trim() ||
            body.length > 65000
          }
          onClick={save}
        >
          Save as Review Comment
        </button>
        <button onClick={props.cancel}>Cancel draft</button>
      </div>
    </div>
  );
}
