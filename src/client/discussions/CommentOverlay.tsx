import { useRef, useState } from "react";
import { Markdown } from "../ui/Markdown";
import type { CommentSelection, LineThread } from "./lineComments";
import { MentionTextarea } from "../ui/MentionTextarea";
import { EditableComment } from "./EditableComment";
import { CommentHeader } from "./CommentHeader";
import { FollowUpButton } from "../progress/FollowUpButton";
import { CommentFrame } from "./CommentFrame";
import { CommentMessages } from "./CommentMessages";
import type { useCommentReads } from "./useCommentReads";
import { activityKeys } from "../resources/activityKeys";
import { backgroundWrite } from "../resources/backgroundWrite";
import type { PullRequestRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { trpc } from "../resources/trpc";

interface Props {
  pr: PullRequestRef;
  selection: CommentSelection;
  thread?: LineThread;
  reads: ReturnType<typeof useCommentReads>;
  body: string;
  stale: boolean;
  /** This composer's comment is still publishing, after the composer closed and reopened. */
  saving?: boolean;
  /** The pending review is publishing, so nothing may be added to or removed from it. */
  locked?: boolean;
  onBodyChange(body: string): void;
  onClose(): void;
  onSaveComment(): void;
  onSaveReviewComment?(): void;
  onDeleteReviewComment?(): void;
  onSaveLocalComment?(): Promise<void>;
  onCommentChanged(): void;
  /** Save the open thread's resolution in the background. */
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
  const published = props.thread && props.thread.pendingCommentIndex === undefined;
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

  /** Keep the local composer open until the comment saves; a failure stays in Activity with Retry. */
  function saveLocalComment() {
    const save = props.onSaveLocalComment;
    if (!save) return;
    backgroundWrite({
      id: localCommentKey,
      activityKey: localCommentKey,
      label: `Save local comment · ${props.selection.line.path}:${props.selection.line.line}`,
      send: async () => {
        setBusy(true);
        try {
          await save();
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
        title={
          kind === "general"
            ? "PR discussion"
            : kind === "review"
              ? "Review summary"
              : published
                ? "Comment thread"
                : props.thread
                  ? "Review comment"
                  : "New comment"
        }
        line={props.selection.line}
        embedded={props.selection.embedded}
        reviewWide={props.selection.reviewWide}
        hideLine={Boolean(kind)}
        outdated={props.thread?.outdated}
        busy={busy}
        activityKeys={overlayActivityKeys}
        onClose={props.onClose}
        status={
          <span
            className={`comment-visibility ${published ? "published" : "local"}`}
            title={published ? "Published to GitHub" : "Not published to GitHub"}
          >
            {published ? "GitHub" : "Local"}
          </span>
        }
      />
      <div className="comment-body">
        {published && (
          <CommentMessages thread={props.thread} reads={props.reads}>
            {props.thread!.comments.map((comment) => (
              <article className="discussion-comment" key={comment.id}>
                {kind === "review" ? (
                  <>
                    <div className="comment-author">
                      <strong>{comment.user.login}</strong>
                    </div>
                    <Markdown body={comment.body} />
                  </>
                ) : (
                  <EditableComment
                    activityKey={activityKeys.commentEdit(
                      alias,
                      `${kind ?? "inline"}:${comment.id}`,
                    )}
                    own={Boolean(comment.own)}
                    header={<strong>{comment.user.login}</strong>}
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
                )}
              </article>
            ))}
          </CommentMessages>
        )}
        {props.thread?.needsReanchoring && (
          <p className="error">
            This thread's original hunk changed or could not be found. Its text and GitHub link are
            kept; choose a new line to place it.
          </p>
        )}
        {props.stale && !published && (
          <p className="error" role="alert">
            This pending review belongs to an older PR head. Start a fresh pending review in PR
            overview before saving a review comment.
          </p>
        )}
        <label className="comment-composer">
          {kind ? "Comment on PR" : published ? "Reply" : "Comment"}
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
          {props.onReanchor && props.thread?.needsReanchoring && (
            <button onClick={props.onReanchor}>Choose new line</button>
          )}
          {!published && props.onSaveLocalComment && (
            <button disabled={busy || !props.body.trim()} onClick={saveLocalComment}>
              Save locally
            </button>
          )}
          <button
            disabled={busy || props.saving || props.locked || !props.body.trim()}
            onClick={props.onSaveComment}
          >
            Save as Comment
          </button>
          {published &&
            !kind &&
            !props.selection.embedded &&
            props.onResolve &&
            props.thread?.resolved !== undefined && (
              <button
                className="thread-resolution"
                disabled={
                  !(props.thread.resolved ? props.thread.canReopen : props.thread.canResolve)
                }
                onClick={() => props.onResolve?.(!props.thread!.resolved)}
              >
                {props.thread.resolved ? "Reopen thread" : "Resolve thread"}
              </button>
            )}
          {published && !kind && props.thread && (
            <FollowUpButton review={props.pr} thread={`github:${props.thread.comments[0].id}`} />
          )}
          {!published && props.onSaveReviewComment && (
            <button
              className="primary"
              disabled={busy || props.locked || props.stale || !props.body.trim()}
              onClick={props.onSaveReviewComment}
            >
              Save as Review Comment
            </button>
          )}
          {props.thread?.pendingCommentIndex !== undefined && props.onDeleteReviewComment && (
            <button disabled={busy || props.locked} onClick={props.onDeleteReviewComment}>
              Delete
            </button>
          )}
        </div>
      </div>
    </CommentFrame>
  );
}
