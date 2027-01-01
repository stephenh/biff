import { useRef, useState } from "react";
import { Markdown } from "../ui/Markdown";
import type { CommentSelection, LineThread } from "./lineComments";
import { MentionTextarea } from "../ui/MentionTextarea";
import { EditableComment } from "./EditableComment";
import { CommentBadge, CommentHeader } from "./CommentHeader";
import { FollowUpButton } from "./FollowUpButton";
import { CommentFrame } from "./CommentFrame";
import { CommentMessages } from "./CommentMessages";
import { ResolutionButton } from "./ThreadResolution";
import type { useReviewCommentReads } from "./useReviewCommentReads";
import { activityKeys } from "../resources/activityKeys";
import { backgroundWrite } from "../resources/backgroundWrite";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { trpc } from "../resources/trpc";

interface Props {
  pr: PullRequestRef;
  selection: CommentSelection;
  thread?: LineThread;
  reads: ReturnType<typeof useReviewCommentReads>;
  body: string;
  draftError?: string;
  /** This composer's comment is still publishing, after the composer closed and reopened. */
  saving?: boolean;
  /** A pending comment or recovered edit still points to code that changed. */
  needsReanchoring?: boolean;
  /** Wait for the pending review to load or finish publishing before changing its comments. */
  locked?: boolean;
  onBodyChange(body: string): void;
  onClose(): void;
  onSaveComment(): void;
  onSaveReviewComment?(): void;
  onDeleteReviewComment?(): void;
  /**
   * Send the text privately, to a new Claude conversation or to the coding agent on this PR. It is
   * undefined for an existing comment, and while the reader moves a comment to a new line.
   */
  ask?: { target: "ai" | "agent"; send(): Promise<void> };
  onCommentChanged(): void;
  /** Resolve or reopen the published thread; undefined for a new or pending comment. */
  onResolve?(resolved: boolean): void;
  onReanchor?(): void;
  onAttachThread?(): void;
}

/**
 * Read a thread or compose a line comment without changing the diff layout.
 *
 * The shared frame supplies either a line dialog or an embedded page inside file comments.
 * The caller retains unsaved text when this composer closes or switches threads.
 */
export function CommentOverlay(props: Props) {
  const composer = useRef<HTMLTextAreaElement>(null);
  const alias = reviewAlias(props.pr);
  const localCommentKey = activityKeys.localComment(alias, props.selection.line);
  const [busy, setBusy] = useState(false);
  const toAgent = props.ask?.target === "agent";
  const askLabel = toAgent ? "Send to agent" : "Ask AI";
  const published = props.thread && !props.thread.pendingComment;
  const kind = props.thread?.kind;
  // The dialog's header shows Activity for the pending review, the composer, and mention suggestions.
  // A published thread adds marking its messages read and editing them. A review summary can't be
  // edited, and only an inline thread has a Follow up button.
  const overlayActivityKeys = [
    activityKeys.pendingReviewLoad(alias),
    localCommentKey,
    activityKeys.githubComments(alias),
    activityKeys.pendingReview(alias),
    activityKeys.mentions(alias),
    ...(published
      ? [
          props.reads.activityKey,
          ...(kind === "review"
            ? []
            : props.thread!.comments.map((comment) =>
                activityKeys.commentEdit(alias, `${kind ?? "inline"}:${comment.id}`),
              )),
          kind ? undefined : activityKeys.followUps(alias),
        ]
      : []),
  ];

  /** Keep the composer open until Biff accepts the text. Activity offers Retry if the request fails. */
  function ask() {
    const send = props.ask?.send;
    if (!send) return;
    backgroundWrite({
      id: localCommentKey,
      activityKey: localCommentKey,
      label: `${askLabel} · ${props.selection.line.path}:${props.selection.line.line}`,
      send: async () => {
        setBusy(true);
        try {
          await send();
        } finally {
          setBusy(false);
        }
      },
    });
  }

  return (
    <CommentFrame
      selection={props.selection}
      label={published ? "Comment thread" : props.thread ? "Review comment" : "New comment"}
      busy={busy}
      composer={composer}
      activityKeys={overlayActivityKeys}
      onClose={props.onClose}
    >
      <CommentHeader
        line={props.selection.line}
        embedded={props.selection.embedded}
        docked={props.selection.docked}
        reviewWide={props.selection.reviewWide}
        hideLine={Boolean(kind)}
        thread={props.thread}
        outdated={props.thread?.outdated}
        busy={busy}
        activityKeys={overlayActivityKeys}
        onClose={props.onClose}
        status={
          props.thread?.comments.length ? <CommentBadge type={props.thread.marker.type} /> : null
        }
      />
      <div className="comment-body">
        {published && (
          <CommentMessages
            thread={props.thread}
            reads={props.reads}
            composer={composer}
            busy={busy}
            onResolve={(resolved) => props.onResolve?.(resolved)}
          >
            {props.thread!.comments.map((comment) =>
              kind === "review" ? (
                <Markdown key={comment.id} body={comment.body} />
              ) : (
                <EditableComment
                  key={comment.id}
                  activityKey={activityKeys.commentEdit(alias, `${kind ?? "inline"}:${comment.id}`)}
                  own={Boolean(comment.own)}
                  body={comment.body}
                  onEdit={async (body) => {
                    await trpc.pr.editOrDeleteComment.mutate({
                      pr: props.pr,
                      id: comment.id,
                      kind: kind ?? "inline",
                      action: "edit",
                      body,
                    });
                    props.onCommentChanged();
                  }}
                  onDelete={async () => {
                    await trpc.pr.editOrDeleteComment.mutate({
                      pr: props.pr,
                      id: comment.id,
                      kind: kind ?? "inline",
                      action: "delete",
                    });
                    props.onCommentChanged();
                    props.onClose();
                  }}
                />
              ),
            )}
          </CommentMessages>
        )}
        {(props.needsReanchoring || props.thread?.needsReanchoring) && (
          <p className="error">
            This thread's original hunk changed or could not be found. Its text and GitHub link are
            kept; choose a new line to place it.
          </p>
        )}
        {props.draftError && <p role="alert">{props.draftError}</p>}
        <label className="comment-composer" data-reply={published && !kind}>
          {kind && "Comment on PR"}
          <MentionTextarea
            pr={props.pr}
            textareaRef={composer}
            label={kind ? "Discussion comment" : published ? "Thread reply" : "Inline comment"}
            placeholder={published && !kind ? "Write a reply…" : "Write a comment…"}
            value={props.body}
            onValueChange={props.onBodyChange}
          />
        </label>
        <div className="comment-actions">
          {props.onAttachThread && (
            <button className="primary" onClick={props.onAttachThread}>
              Attach thread here
            </button>
          )}
          {props.onReanchor && (props.needsReanchoring || props.thread?.needsReanchoring) && (
            <button disabled={busy || props.locked || props.saving} onClick={props.onReanchor}>
              Choose new line
            </button>
          )}
          {props.ask && (
            <button
              className="ask-ai"
              // Without text, Ask AI opens its own composer, but the agent needs a comment to act
              // on.
              disabled={busy || (toAgent && !props.body.trim())}
              title={
                toAgent
                  ? "Send privately to the coding agent working on this PR"
                  : "Ask Claude privately in Biff"
              }
              onClick={ask}
            >
              {askLabel}
            </button>
          )}
          <button
            disabled={
              busy || props.saving || props.locked || props.needsReanchoring || !props.body.trim()
            }
            onClick={props.onSaveComment}
          >
            Post to GitHub
          </button>
          {props.thread && props.onResolve && (
            <ResolutionButton thread={props.thread} busy={busy} onResolve={props.onResolve} />
          )}
          {published && !kind && props.thread && (
            <FollowUpButton review={props.pr} thread={`github:${props.thread.comments[0].id}`} />
          )}
          {!published && props.onSaveReviewComment && (
            <button
              className="primary"
              disabled={
                busy ||
                props.locked ||
                !props.body.trim() ||
                (props.saving &&
                  (!props.thread || props.body === props.thread.pendingComment?.body))
              }
              onClick={props.onSaveReviewComment}
            >
              Add to Review
            </button>
          )}
          {props.thread?.pendingComment && props.onDeleteReviewComment && (
            <button
              disabled={busy || props.locked || props.saving}
              onClick={props.onDeleteReviewComment}
            >
              Delete
            </button>
          )}
        </div>
      </div>
    </CommentFrame>
  );
}
