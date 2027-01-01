import { CommentOverlay } from "./CommentOverlay";
import type { CommentSelection, LineThread } from "./lineComments";
import type { useReviewCommentReads } from "./useReviewCommentReads";
import { useDiscussionDrafts } from "./useDiscussionDraft";
import { resolveOpenThread } from "./ThreadResolution";
import { activityKeys } from "../resources/activityKeys";
import { backgroundWrite } from "../resources/backgroundWrite";
import type { useConversation } from "./useConversation";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { trpc } from "../resources/trpc";
import { useActivityEntries } from "../resources/activity";

/** The inbox, review-wide browser, and inline viewer share one published-thread composer. */
export function GitHubCommentThread(props: {
  pr: PullRequestRef;
  thread: LineThread;
  selection: CommentSelection;
  reads: ReturnType<typeof useReviewCommentReads>;
  onClose(): void;
  conversation: ReturnType<typeof useConversation>;
  onResolve(thread: LineThread, resolved: boolean): void;
  onReanchor?(): void;
}) {
  const replyTo = props.thread.kind ? undefined : props.thread.comments[0].id;
  const alias = reviewAlias(props.pr);
  const draftKey = props.thread.kind ? props.thread.id : String(replyTo);
  const drafts = useDiscussionDrafts(props.pr);
  const body = drafts.bodies[draftKey]?.body ?? "";
  // One Activity entry per thread, so a reopened thread sees its reply is still saving.
  const writeId = `${activityKeys.githubComments(alias)}:${draftKey}`;
  const saving = useActivityEntries().some(
    (entry) => entry.id === writeId && entry.status === "saving",
  );

  /**
   * Close the composer at once and publish the comment in the background.
   *
   * The text stays in the thread's draft until GitHub accepts it, so a failure reopens with the
   * text and Activity offers Retry. Retrying the same draft reuses its submission ID.
   */
  function publish() {
    if (!body.trim()) return;
    const id = drafts.bodies[draftKey].id;
    backgroundWrite({
      id: writeId,
      activityKey: activityKeys.githubComments(alias),
      label: `Comment ${props.thread.location.path}`,
      send: async () => {
        const comment = await trpc.pr.postComment.mutate({
          pr: props.pr,
          body,
          replyTo,
          submissionId: id,
        });
        props.conversation.addComment(replyTo ? "inline" : "comments", comment);
        // Use the submitted thread snapshot so replies arriving during publication stay unread.
        props.reads.markRead(props.thread);
        // Text typed after this save stays in the draft for the next one.
        drafts.acknowledge(draftKey);
        props.conversation.refresh();
      },
    });
    props.onClose();
    props.selection.onSubmitted?.();
  }

  return (
    <CommentOverlay
      pr={props.pr}
      thread={props.thread}
      selection={props.selection}
      reads={props.reads}
      body={body}
      onBodyChange={(value) => drafts.setComment(draftKey, value)}
      draftError={drafts.error(draftKey)}
      saving={saving}
      onClose={props.onClose}
      onSaveComment={publish}
      onCommentChanged={props.conversation.refresh}
      onResolve={(resolved) => resolveOpenThread(props.thread, resolved, props)}
      onReanchor={props.onReanchor}
    />
  );
}
