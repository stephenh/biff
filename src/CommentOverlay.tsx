import { useRef, useState } from "react";
import { Markdown } from "./Markdown";
import type { CommentSelection, LineThread } from "./lineComments";
import { MentionTextarea } from "./MentionTextarea";
import { EditableComment } from "./EditableComment";
import { CommentHeader } from "./CommentHeader";
import { FollowUpButton } from "./FollowUpButton";
import { CommentFrame } from "./CommentFrame";
import { CommentMessages } from "./CommentMessages";
import type { useCommentReads } from "./useCommentReads";
import { ActivityScope } from "./ActivityStatus";
import { backgroundWrite } from "./backgroundWrite";
import { commentPublications, publicationPending } from "./commentPublications";
import type { PullRequestRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";

interface Props {
  pr: PullRequestRef;
  selection: CommentSelection;
  thread?: LineThread;
  reads: ReturnType<typeof useCommentReads>;
  body: string;
  stale: boolean;
  /** The review draft is publishing, so nothing may be added to or removed from it. */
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
  const scope = `local-comment:${alias}:${JSON.stringify(props.selection.line)}`;
  const [busy, setBusy] = useState(false);
  const published = props.thread && props.thread.draftIndex === undefined;
  const kind = props.thread?.kind;
  const pending = Boolean(
    props.thread?.comments[0] && publicationPending(props.thread.comments[0]),
  );

  /** Keep the local composer open until the comment saves; a failure stays in Activity with Retry. */
  function saveLocalComment() {
    const save = props.onSaveLocalComment;
    if (!save) return;
    backgroundWrite({
      id: scope,
      scope,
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
        onClose={props.onClose}
        status={
          <span
            className={`comment-visibility ${published && !pending ? "published" : "local"}`}
            title={published && !pending ? "Published to GitHub" : "Not published to GitHub"}
          >
            {pending ? "Not published" : published ? "GitHub" : "Local"}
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
                    scope={`${alias}:${kind ?? "inline"}:${comment.id}`}
                    own={Boolean(comment.own)}
                    header={<strong>{comment.user.login}</strong>}
                    body={comment.body}
                    onEdit={async (body) => {
                      await trpc.pr.changeComment.mutate({
                        pr: props.pr,
                        id: comment.id,
                        kind: kind ?? "inline",
                        action: "edit",
                        body,
                      });
                      props.onCommentChanged();
                    }}
                    onDelete={async () => {
                      await trpc.pr.changeComment.mutate({
                        pr: props.pr,
                        id: comment.id,
                        kind: kind ?? "inline",
                        action: "delete",
                      });
                      commentPublications.remove(alias, kind ? "comments" : "inline", comment.id);
                      props.onCommentChanged();
                      props.onClose();
                    }}
                  />
                )}
              </article>
            ))}
          </CommentMessages>
        )}
        <ActivityScope scope={`load:${alias}/review-draft`} />
        <ActivityScope scope={scope} />
        {props.thread?.needsReanchoring && (
          <p className="error">
            This thread's original hunk changed or could not be found. Its text and GitHub link are
            kept; choose a new line to place it.
          </p>
        )}
        <ActivityScope scope={`github-comments:${alias}`} />
        <ActivityScope scope={`review-draft:${alias}`} />
        {props.stale && !published && (
          <p className="error" role="alert">
            This review draft belongs to an older PR head. Start a fresh draft in PR overview before
            saving a review comment.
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
            disabled={busy || props.locked || (pending && !kind) || !props.body.trim()}
            onClick={props.onSaveComment}
          >
            Save as Comment
          </button>
          {published &&
            !pending &&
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
          {published && !pending && !kind && props.thread && (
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
          {props.thread?.draftIndex !== undefined && props.onDeleteReviewComment && (
            <button disabled={busy || props.locked} onClick={props.onDeleteReviewComment}>
              Delete
            </button>
          )}
        </div>
      </div>
    </CommentFrame>
  );
}
