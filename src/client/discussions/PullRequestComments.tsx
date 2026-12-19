import { useMemo, useState } from "react";
import type { usePullRequestThreads } from "./usePullRequestThreads";
import type { PullRequest } from "../../shared/pullRequests/pullRequests";
import type { PullRequestRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import type { CodeLocation } from "../navigation/navigation";
import type { CommentSelection, LineThread } from "./lineComments";
import type { useConversation } from "./useConversation";
import { LocalDiscussionPanel, BiffThreadComposer, type LocalDiscussion } from "./LocalDiscussion";
import {
  buildDiscussionThreads,
  buildThreads,
  generalDiscussionThread,
  resolveConversationThread,
} from "./githubCommentThreads";
import { useCommentReads } from "./useCommentReads";
import { FileComments } from "./FileComments";
import { GitHubCommentThread } from "./GitHubCommentThread";
import { activityKeys } from "../resources/activityKeys";

/** Feed PR discussions into the same list, keyboard navigation, and thread detail as file comments. */
export function PullRequestComments(props: {
  pr: PullRequestRef;
  pullRequest: PullRequest;
  conversation: ReturnType<typeof useConversation>;
  local?: LocalDiscussion;
  unreadOnly?: boolean;
  onClose(): void;
  onGoToCode?(line: CodeLocation): void;
  onChooseLine?(githubId: number): void;
  reviewThreads?: ReturnType<typeof usePullRequestThreads>;
  onOpenPendingComment?(selection: CommentSelection): void;
  onReanchorPendingComment?(id: string): void;
}) {
  const [active, setActive] = useState<CommentSelection>();
  const alias = reviewAlias(props.pr);
  // Go to code must use the same lines as the open diff. The inbox has no diff open.
  const threads = useMemo(
    () =>
      props.reviewThreads?.discussionThreads ??
      buildDiscussionThreads(
        props.conversation.data,
        buildThreads(props.conversation.data, []),
        props.pullRequest.user.login,
      ),
    [props.conversation.data, props.pullRequest.user.login, props.reviewThreads?.discussionThreads],
  );
  const reads = useCommentReads(props.pr, threads, props.conversation.data?.commentReads);
  const allThreads = useMemo(
    () => [...reads.threads, ...(props.local?.allThreads ?? [])],
    [reads.threads, props.local?.allThreads],
  );
  const files = useMemo(
    () =>
      [
        ...new Set(
          allThreads.filter((thread) => !thread.kind).map((thread) => thread.location.path),
        ),
      ].map((name) => ({ name })),
    [allThreads],
  );
  const thread =
    allThreads.find((thread) => thread.id === active?.threadId) ??
    (active?.threadId === "general" ? generalDiscussionThread() : undefined);

  /** Local and GitHub threads retain their own permission and persistence contracts. */
  function resolve(thread: LineThread, resolved: boolean, complete = false) {
    if (thread.id.startsWith("local:")) props.local?.resolveThread(thread, resolved);
    else resolveConversationThread(props.pr, props.conversation, thread, resolved, complete);
  }

  /** Opening a conversation does not acknowledge its unread messages. */
  function open(selection: CommentSelection) {
    if (selection.threadId?.startsWith("pending-") && props.onOpenPendingComment) {
      props.onOpenPendingComment(selection);
      return;
    }
    if (selection.threadId?.startsWith("local:") && props.local) props.local.open(selection);
    else setActive(selection);
  }

  const content =
    active && thread ? (
      <GitHubCommentThread
        key={thread.id}
        pr={props.pr}
        thread={thread}
        selection={active}
        reads={reads}
        onClose={() => setActive(undefined)}
        conversation={props.conversation}
        onResolve={resolve}
        onReanchor={
          props.onChooseLine && !thread.kind
            ? () => props.onChooseLine?.(thread.comments[0].id)
            : undefined
        }
      />
    ) : (
      props.local?.activeThreadId && <BiffThreadComposer local={props.local} />
    );

  return (
    <FileComments
      files={files}
      path=""
      threads={allThreads}
      activityKeys={[props.local?.activityKey, activityKeys.githubComments(alias)]}
      reviewOnly
      unreadOnly={props.unreadOnly}
      threadContent={content}
      activeThreadId={active?.threadId ?? props.local?.activeThreadId}
      activityKey={props.conversation.activityKey}
      loading={!props.conversation.data && props.conversation.loading}
      error={props.conversation.error}
      onRetry={props.conversation.refresh}
      onGoToCode={props.onGoToCode}
      context={
        <>
          <strong>{props.pullRequest.title}</strong>
          {props.reviewThreads?.pendingComments
            .filter((comment) => comment.needsReanchoring && comment.id)
            .map((comment) => (
              <div key={comment.id}>
                <span>
                  {comment.path}:{comment.line} · Pending comment needs a new location
                </span>{" "}
                <button onClick={() => props.onReanchorPendingComment?.(comment.id!)}>
                  Choose new line
                </button>
              </div>
            ))}
          {props.local && <LocalDiscussionPanel local={props.local} />}
        </>
      }
      onRead={(thread) => {
        if (thread.id.startsWith("local:") && props.local) props.local.markRead(thread);
        else reads.markRead(thread);
      }}
      onComplete={(thread) => resolve(thread, true, true)}
      onReply={open}
      onResolve={resolve}
      onClose={props.onClose}
      onNewComment={() =>
        open({
          threadId: "general",
          line: generalDiscussionThread().location,
          embedded: true,
          reviewWide: true,
        })
      }
    />
  );
}
