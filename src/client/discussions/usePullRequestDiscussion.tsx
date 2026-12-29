import { useMemo, useState } from "react";
import type { PullRequestRef } from "../../server/trpc/refs";
import type { PullRequestDiff } from "../../shared/pullRequests/pullRequests";
import { CommentOverlay } from "./CommentOverlay";
import { GitHubCommentThread } from "./GitHubCommentThread";
import { resolveConversationThread } from "./githubCommentThreads";
import type { CommentSelection, LineThread } from "./lineComments";
import { useLocalDiscussion } from "./LocalDiscussion";
import { useCommentReads } from "./useCommentReads";
import { useConversation } from "./useConversation";
import { usePendingReviewWithActivity } from "./usePendingReview";
import { usePullRequestComposer } from "./usePullRequestComposer";
import { usePullRequestThreads } from "./usePullRequestThreads";

/**
 * What the reader is moving to a new line: a saved review comment, or a published thread's
 * attachment in Biff. Moving one cancels moving the other.
 */
type Reanchoring = { kind: "pendingComment"; id: string } | { kind: "thread"; githubId: number };

/**
 * Share PR previews and the comment composer between the full diff and the mobile reader.
 *
 * Both views can post to GitHub or save drafts. Only the full diff lets readers move threads.
 */
export function usePullRequestDiscussion(
  pr: PullRequestRef,
  review: PullRequestDiff,
  layout: { docked: true } | { docked?: false; onOpenFromList(selection: CommentSelection): void },
) {
  const pullRequest = review.pr;
  const pendingReview = usePendingReviewWithActivity(
    pr,
    pullRequest.head.sha,
    pullRequest.base.sha,
  );
  const conversation = useConversation(pr);
  const [reanchoring, setReanchoring] = useState<Reanchoring>();
  const pullRequestThreads = usePullRequestThreads(pr, pullRequest, conversation, pendingReview);
  const local = useLocalDiscussion(
    review.commit === "all" ? pr : undefined,
    { commitId: pullRequest.head.sha, baseCommitId: pullRequest.base.sha },
    conversation.data?.viewer,
    conversation.refresh,
    layout.docked ? undefined : layout.onOpenFromList,
  );
  const reads = useCommentReads(
    pr,
    pullRequestThreads.discussionThreads,
    conversation.data?.commentReads,
  );
  const commentThreads = useMemo(
    () => [...reads.threads, ...local.allThreads],
    [reads.threads, local.allThreads],
  );
  const composer = usePullRequestComposer({
    pr,
    pullRequest,
    pendingReview,
    threads: reads.threads,
    conversation,
    local,
    reanchorPendingCommentId: reanchoring?.kind === "pendingComment" ? reanchoring.id : undefined,
    onReviewCommentSaved: () =>
      setReanchoring((current) => (current?.kind === "pendingComment" ? undefined : current)),
  });
  const { active, setActive, thread: readThread } = composer;
  const visibleThreads = useMemo(
    () => [...reads.threads.filter((thread) => !thread.kind && !thread.outdated), ...local.threads],
    [reads.threads, local.threads],
  );

  /** Biff threads keep their own reply composer, including private AI follow-ups. */
  function open(selection: CommentSelection) {
    if (layout.docked) selection = { ...selection, docked: true };
    if (selection.threadId?.startsWith("local:")) local.open(selection);
    else setActive(selection);
  }

  /** Biff threads and GitHub threads each save their resolution to their own owner. */
  function resolveComment(thread: LineThread, resolved: boolean, complete = false) {
    if (thread.id.startsWith("local:")) local.resolveThread(thread, resolved);
    else resolveConversationThread(pr, conversation, thread, resolved, complete);
  }

  /** Attach the published thread being re-anchored at the open composer's line. */
  function attachPublishedThread() {
    if (!active || reanchoring?.kind !== "thread") return;
    if (!pullRequestThreads.canReanchor(reanchoring.githubId)) return;
    pullRequestThreads.reanchorThread(reanchoring.githubId, active.line);
    setReanchoring(undefined);
    setActive(undefined);
  }

  /** Restore a removed draft to the pending review before asking for its replacement line. */
  function movePendingComment() {
    const id = readThread?.pendingComment?.id ?? composer.saveReviewComment();
    if (!id) return;
    setReanchoring({ kind: "pendingComment", id });
    composer.close();
  }

  const composerContent =
    active &&
    (readThread && !readThread.pendingComment ? (
      <GitHubCommentThread
        key={readThread.id}
        pr={pr}
        selection={active}
        thread={readThread}
        reads={reads}
        onClose={() => setActive(undefined)}
        conversation={conversation}
        onResolve={resolveComment}
        onReanchor={
          !active.docked &&
          !readThread.kind &&
          pullRequestThreads.canReanchor(readThread.comments[0].id)
            ? () => {
                setReanchoring({ kind: "thread", githubId: readThread.comments[0].id });
                setActive(undefined);
              }
            : undefined
        }
      />
    ) : (
      <CommentOverlay
        key={composer.bodyKey}
        pr={pr}
        selection={active}
        thread={readThread}
        reads={reads}
        body={composer.body}
        onBodyChange={composer.setBody}
        draftError={composer.draftError}
        saving={composer.saving}
        needsReanchoring={composer.needsReanchoring}
        locked={!pendingReview.loaded || pendingReview.publishing}
        onClose={composer.close}
        onSaveComment={composer.saveComment}
        onSaveReviewComment={composer.saveReviewComment}
        onDeleteReviewComment={composer.deleteReviewComment}
        onReanchor={!layout.docked && !active.embedded ? movePendingComment : undefined}
        ask={
          !readThread && !composer.needsReanchoring && !reanchoring && local.review
            ? { target: composer.askTarget, send: composer.ask }
            : undefined
        }
        onCommentChanged={conversation.refresh}
        onAttachThread={reanchoring?.kind === "thread" ? attachPublishedThread : undefined}
      />
    ));

  // Wait for the pending review before deciding that a saved comment has disappeared.
  const unsentEdits =
    pendingReview.loaded &&
    !reanchoring &&
    !active &&
    !local.active &&
    Array.from(composer.detached, ([key, selection]) => (
      <button key={key} onClick={() => open(selection)}>
        Unsent edit · {selection.line.path}:{selection.line.line}
      </button>
    ));

  return {
    local,
    conversation,
    pendingReview,
    pullRequestThreads,
    reads,
    visibleThreads,
    commentThreads,
    composer,
    composerContent,
    unsentEdits,
    open,
    resolveComment,
    reanchoring,
    setReanchoring,
  };
}
