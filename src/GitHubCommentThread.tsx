import { CommentOverlay } from "./CommentOverlay";
import type { CommentSelection, LineThread } from "./lineComments";
import type { useCommentReads } from "./useCommentReads";
import { useDiscussionDraft } from "./discussionDraft";
import { backgroundSaves } from "./optimisticSave";
import { commentPublications, publicationPending } from "./commentPublications";
import type { PullRequestRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";

/** The inbox, review-wide browser, and inline viewer share one published-thread composer. */
export function GitHubCommentThread(props: {
  pr: PullRequestRef;
  thread: LineThread;
  selection: CommentSelection;
  reads: ReturnType<typeof useCommentReads>;
  onClose(): void;
  onChanged(): void;
  onResolve?(thread: LineThread, resolved: boolean): void;
  onReanchor?(): void;
}) {
  const replyTo = props.thread.kind ? undefined : props.thread.comments[0].id;
  const alias = reviewAlias(props.pr);
  const draft = useDiscussionDraft(props.pr, props.thread.kind ? props.thread.id : String(replyTo));

  /** Save exact text with a stable retry ID; acknowledgement must not clear a newer draft. */
  function publish() {
    if (
      !draft.comment.trim() ||
      (!props.thread.kind &&
        props.thread.comments[0] &&
        publicationPending(props.thread.comments[0]))
    )
      return;
    const id = crypto.randomUUID();
    commentPublications.add(alias, id, replyTo ? "inline" : "comments", {
      body: draft.comment,
      user: { login: "You" },
      html_url: "",
      ...(replyTo ? { in_reply_to_id: replyTo } : {}),
    });
    void backgroundSaves.submit(
      `github-comments:${alias}`,
      replyTo ? `thread:${replyTo}` : "general",
      id,
      `Comment ${props.thread.location.path}`,
      async () => {
        const comment = await trpc.pr.postComment.mutate({
          pr: props.pr,
          body: draft.comment,
          replyTo,
          submissionId: id,
        });
        commentPublications.acknowledge(alias, id, comment);
        // Use the submitted thread snapshot so replies arriving during publication stay unread.
        props.reads.markRead(props.thread);
        draft.acknowledge();
        props.onChanged();
      },
    );
    props.onClose();
    props.selection.onSubmitted?.();
  }

  return (
    <CommentOverlay
      pr={props.pr}
      thread={props.thread}
      selection={props.selection}
      reads={props.reads}
      body={draft.comment}
      onBodyChange={draft.setComment}
      stale={false}
      onClose={props.onClose}
      onSaveComment={publish}
      onCommentChanged={props.onChanged}
      onResolve={(resolved) => props.onResolve?.(props.thread, resolved)}
      onReanchor={props.onReanchor}
    />
  );
}
