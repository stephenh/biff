import { useEffect, useRef, useState } from "react";
import { CommentOverlay } from "./CommentOverlay";
import type { CommentSelection, LineThread } from "./lineComments";
import type { useCommentReads } from "./useCommentReads";
import { useDiscussionDraft } from "./useDiscussionDraft";
import { activityKeys } from "../resources/activityKeys";
import { backgroundWrite } from "../resources/backgroundWrite";
import type { useConversation } from "./useConversation";
import type { PullRequestRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { trpc } from "../resources/trpc";

/** The inbox, review-wide browser, and inline viewer share one published-thread composer. */
export function GitHubCommentThread(props: {
  pr: PullRequestRef;
  thread: LineThread;
  selection: CommentSelection;
  reads: ReturnType<typeof useCommentReads>;
  onClose(): void;
  conversation: ReturnType<typeof useConversation>;
  onResolve?(thread: LineThread, resolved: boolean): void;
  onReanchor?(): void;
}) {
  const replyTo = props.thread.kind ? undefined : props.thread.comments[0].id;
  const alias = reviewAlias(props.pr);
  const draft = useDiscussionDraft(props.pr, props.thread.kind ? props.thread.id : String(replyTo));

  const [saving, setSaving] = useState(false);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  /**
   * Keep the composer open until GitHub accepts the comment, then show it and close.
   *
   * The submission ID is fixed per click, so Retry in Activity cannot post twice. A failure keeps
   * the text in the composer. The reader may close the composer meanwhile; the text stays in its
   * draft, and success then closes nothing.
   */
  function publish() {
    if (!draft.comment.trim()) return;
    const id = crypto.randomUUID();
    const body = draft.comment;
    backgroundWrite({
      id: `${activityKeys.githubComments(alias)}:${id}`,
      activityKey: activityKeys.githubComments(alias),
      label: `Comment ${props.thread.location.path}`,
      send: async () => {
        setSaving(true);
        try {
          const comment = await trpc.pr.postComment.mutate({
            pr: props.pr,
            body,
            replyTo,
            submissionId: id,
          });
          props.conversation.addComment(replyTo ? "inline" : "comments", comment);
          // Use the submitted thread snapshot so replies arriving during publication stay unread.
          props.reads.markRead(props.thread);
          const cleared = draft.acknowledge();
          props.conversation.refresh();
          // Newer text typed while saving keeps the composer open.
          if (!mounted.current || !cleared) return;
          props.onClose();
          props.selection.onSubmitted?.();
        } finally {
          setSaving(false);
        }
      },
    });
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
      saving={saving}
      onClose={props.onClose}
      onSaveComment={publish}
      onCommentChanged={props.conversation.refresh}
      onResolve={(resolved) => props.onResolve?.(props.thread, resolved)}
      onReanchor={props.onReanchor}
    />
  );
}
