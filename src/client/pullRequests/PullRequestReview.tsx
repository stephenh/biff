import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useLocation, useSearch } from "wouter";
import type { FileDiffContentsLoader } from "@pierre/diffs";
import type { PullRequestDiff, PullRequestStatus, StackPosition } from "../../shared/types";
import type { PullRequestRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { useResource, resourceLabel } from "../resources/resource";
import { trpc } from "../resources/trpc";
import { Viewer } from "../viewer/Viewer";
import { PullRequestOverview } from "./PullRequestOverview";
import { PullRequestComments } from "../discussions/PullRequestComments";
import { GitHubCommentThread } from "../discussions/GitHubCommentThread";
import { usePendingReview } from "../discussions/pendingReview";
import { CommentOverlay } from "../discussions/CommentOverlay";
import type { CommentSelection, LineThread } from "../discussions/lineComments";
import { LinkedLocalReview } from "../workingCopies/LocalReviewOptions";
import { useDocumentTitle } from "../ui/reactHooks";
import {
  LocalDiscussionPanel,
  BiffThreadComposer,
  useLocalDiscussion,
} from "../discussions/LocalDiscussion";
import { useCommentReads } from "../discussions/useCommentReads";
import { ActiveTime } from "../progress/ActiveTime";
import { backgroundWrite, writeEntries } from "../resources/backgroundWrite";
import { resolveConversationThread } from "../discussions/githubCommentThreads";
import { useConversation } from "../discussions/useConversation";
import { useActivity } from "../resources/activity";
import { activityKeys } from "../resources/activityKeys";
import { PullRequestStack } from "./PullRequestStack";
import { PullRequestStatusIndicators } from "./PullRequestStatusIndicators";
import type { CodeLocation } from "../navigation/navigation";
import { ReviewPage } from "../app/ReviewPage";
import { usePullRequestThreads } from "../discussions/usePullRequestThreads";
import { usePullRequestComposer } from "../discussions/usePullRequestComposer";

/**
 * What the reader is moving to a new line: a saved review comment, or a published thread's
 * attachment in Biff. Moving one cancels moving the other.
 */
type Reanchoring = { kind: "pendingComment"; id: string } | { kind: "thread"; githubId: number };

/** One PR view supports the diff, a metadata overview, and the shared comment browser. */
export function PullRequestReview(props: { owner: string; repo: string; number: string }) {
  const repository = `${props.owner}/${props.repo}`;
  const pr = { repo: repository, number: Number(props.number) };
  const alias = reviewAlias(pr);
  const commit = new URLSearchParams(useSearch()).get("commit") || "all";
  const [, navigate] = useLocation();
  const resource = useResource<PullRequestDiff>({
    key: `${alias}/review?commit=${encodeURIComponent(commit)}`,
    label: resourceLabel("Load review", pr),
    load: (signal) => trpc.pr.openDiff.query({ pr, commit }, { signal }),
  });
  const stack = useResource<StackPosition | null>({
    key: `${alias}/stack`,
    label: resourceLabel("Load PR stack", pr),
    load: (signal) => trpc.pr.stack.query({ pr }, { signal }),
  });
  const status = useResource<PullRequestStatus>({
    key: `${alias}/status`,
    label: resourceLabel("Refresh PR status", pr),
    cached: (signal, refresh) => trpc.pr.status.query({ pr, refresh }, { signal }),
  });
  const [panelOpen, setPanelOpen] = useState<"overview" | "comments" | undefined>(
    new URLSearchParams(useSearch()).get("comments") === "unread" ? "comments" : undefined,
  );
  const [updateTarget, setUpdateTarget] = useState<HTMLSpanElement | null>(null);
  const data = resource.data;

  useDocumentTitle(
    `${data?.pr.title || `PR #${props.number}`}${commit === "all" ? "" : ` · ${commit.slice(0, 8)}`}`,
  );

  useEffect(() => {
    /** Check mutable status without reloading the diff or disrupting the current review. */
    function refreshStatus() {
      if (document.visibilityState === "visible") status.refreshQuiet();
    }
    const timer = window.setInterval(refreshStatus, 120000);
    window.addEventListener("focus", refreshStatus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshStatus);
    };
  }, [alias]);

  /** Clear the new-changes pill now; the acknowledgment pins the version the reader saw. */
  function markReviewed(head: string) {
    const version = status.data?.newChangesVersion;
    if (!status.data?.viewerNewChanges || version === undefined) return;
    status.setData((current) => current && { ...current, viewerNewChanges: false });
    // The overview reports this write under the key the inbox uses for the same action.
    backgroundWrite({
      activityKey: activityKeys.newChanges(),
      label: `Mark changes reviewed · ${repository} #${props.number}`,
      send: async () => {
        await trpc.inbox.acknowledgeChanges.mutate({ pr, head, version });
      },
      failed: status.refreshQuiet,
    });
  }

  return (
    <ReviewPage
      title={
        <>
          <div className="pr-review-heading">
            <strong title={data?.pr.title}>{data?.pr.title || `PR #${props.number}`}</strong>
            <PullRequestStatusIndicators
              status={status.data}
              repository={repository}
              number={props.number}
            />
            <span className="pr-update-slot" ref={setUpdateTarget} />
          </div>
          <div className="review-metadata">
            <a
              className="pr-github-link"
              href={`https://github.com/${repository}/pull/${props.number}`}
              target="_blank"
              rel="noreferrer"
              title="Open PR on GitHub in a new tab"
            >
              {repository} #{props.number}
            </a>
            <select
              className="review-range-select"
              aria-label="PR commit"
              title="Choose all changes or an individual commit"
              value={commit}
              onChange={(event) => {
                // Return to the compact label and release keyboard focus back to the review.
                event.currentTarget.blur();
                navigate(`/pr/${repository}/${props.number}?commit=${event.target.value}`);
              }}
            >
              <option value="all">All changes</option>
              {data?.commits.map((entry) => (
                <option key={entry.sha} value={entry.sha}>
                  {entry.sha.slice(0, 8)} · {entry.commit.message.split("\n")[0]}
                </option>
              ))}
              {commit !== "all" && !data?.commits.some((entry) => entry.sha === commit) && (
                <option value={commit}>{commit.slice(0, 8)}</option>
              )}
            </select>
            {stack.data && (
              <PullRequestStack
                repository={repository}
                number={props.number}
                stack={stack.data}
                status={status.data}
              />
            )}
          </div>
        </>
      }
      status={
        <>
          {data && <ActiveTime review={pr} head={data.pr.head.sha} />}
          {data && !resource.loading && <LinkedLocalReview key={resource.version} pr={pr} />}
        </>
      }
      actions={
        <>
          <button onClick={() => setPanelOpen("overview")}>PR overview</button>
          <button onClick={() => setPanelOpen("comments")}>Review comments</button>
        </>
      }
      loaded={Boolean(data)}
      loading={resource.loading}
      error={resource.error}
    >
      {data && (
        <PullRequestContent
          key={`${alias}:${commit}:${resource.version}`}
          pr={pr}
          review={data}
          status={status.data}
          source={`${repository} #${props.number} · ${commit === "all" ? "all changes" : commit.slice(0, 8)}`}
          updateTarget={updateTarget}
          panelOpen={panelOpen}
          onClosePanel={() => setPanelOpen(undefined)}
          onReviewSubmitted={status.refresh}
          onMarkReviewed={markReviewed}
        />
      )}
    </ReviewPage>
  );
}

/**
 * Share the discussion and the pending review between the diff, overlay, and summary panel.
 *
 * Keep PR-level thread coordinates out of single-commit views, where line numbers
 * can describe a different version of the file.
 */
function PullRequestContent(props: {
  pr: PullRequestRef;
  review: PullRequestDiff;
  status?: PullRequestStatus;
  source: string;
  updateTarget: HTMLSpanElement | null;
  panelOpen?: "overview" | "comments";
  onClosePanel(): void;
  onReviewSubmitted(): void;
  onMarkReviewed(head: string): void;
}) {
  const alias = reviewAlias(props.pr);
  const pullRequest = props.review.pr;
  const pendingReview = usePendingReview(props.pr, pullRequest.head.sha, pullRequest.base.sha);
  useActivity({
    activityKey: activityKeys.pendingReviewLoad(alias),
    label: "Load pending review",
    loading: !pendingReview.loaded,
    error: pendingReview.storageError,
    retry: () => void pendingReview.retryLoad(),
  });
  const conversation = useConversation(props.pr);
  const [focus, setFocus] = useState<(CodeLocation & { request: number }) | undefined>(
    initialCommentFocus,
  );
  const [reanchoring, setReanchoring] = useState<Reanchoring>();
  const pullRequestThreads = usePullRequestThreads(
    props.pr,
    pullRequest,
    conversation,
    pendingReview.content.comments,
  );
  const threads = pullRequestThreads.threads;
  const discussionThreads = pullRequestThreads.discussionThreads;
  const comparisonChanged = Boolean(
    (pendingReview.content.currentHead &&
      pendingReview.content.currentHead !== pullRequest.head.sha) ||
    (pendingReview.content.currentBase &&
      pendingReview.content.currentBase !== pullRequest.base.sha),
  );
  const loadDiffFiles: FileDiffContentsLoader = loadContents;
  const symbolSource = {
    review: props.pr,
    head: props.review.commit === "all" ? pullRequest.head.sha : props.review.commit,
    base: pullRequest.base.sha,
    single: props.review.commit !== "all",
  };
  const local = useLocalDiscussion(
    props.review.commit === "all" ? props.pr : undefined,
    { commitId: pullRequest.head.sha, baseCommitId: pullRequest.base.sha },
    conversation.data?.viewer,
    conversation.refresh,
    openBiffThread,
  );
  const composer = usePullRequestComposer({
    pr: props.pr,
    pullRequest,
    pendingReview,
    conversation,
    threads: discussionThreads,
    local,
    reanchorPendingCommentId: reanchoring?.kind === "pendingComment" ? reanchoring.id : undefined,
    onReviewCommentSaved: () =>
      setReanchoring((current) => (current?.kind === "pendingComment" ? undefined : current)),
  });
  const active = composer.active;
  const setActive = composer.setActive;
  const reads = useCommentReads(props.pr, discussionThreads, conversation.data?.commentReads);
  const inlineReads = useMemo(
    () =>
      reads.threads.filter(
        (entry) => entry.id.startsWith("comment-") || entry.id.startsWith("pending-"),
      ),
    [reads.threads],
  );
  const visibleThreads = useMemo(
    () => [...inlineReads.filter((thread) => !thread.outdated), ...local.threads],
    [inlineReads, local.threads],
  );
  const commentThreads = useMemo(
    () => [...reads.threads, ...local.allThreads],
    [reads.threads, local.allThreads],
  );

  /** Outdated GitHub discussions remain accessible even when their line no longer exists. */
  function openFollowUpThread(id: string) {
    props.onClosePanel();
    if (id.startsWith("local:")) {
      local.openFollowUp(id);
      return;
    }
    const target = threads.find((entry) => `github:${entry.comments[0]?.id}` === id);
    if (target) {
      if (!target.outdated) viewLine(target.location);
      setActive({ threadId: target.id, line: target.location });
    }
  }

  /** Load context against the SHAs shown by this review, even after a new push. */
  function loadContents(file: Parameters<FileDiffContentsLoader>[0]) {
    return trpc.pr.contents.mutate({
      pr: props.pr,
      head: props.review.commit === "all" ? pullRequest.head.sha : props.review.commit,
      base: pullRequest.base.sha,
      single: props.review.commit !== "all",
      path: file.name,
      oldPath: file.prevName ?? file.name,
    });
  }

  /** Close the overview so it cannot cover a line's floating composer. */
  function openComments(selection: CommentSelection) {
    props.onClosePanel();
    if (selection.threadId?.startsWith("local:")) local.open(selection);
    else composer.open(selection);
  }

  /** Biff threads and GitHub threads each save their resolution to their own owner. */
  function resolveComment(thread: LineThread, resolved: boolean, complete = false) {
    if (thread.id.startsWith("local:")) local.resolveThread(thread, resolved);
    else resolveConversationThread(props.pr, conversation, thread, resolved, complete);
  }

  /** Carry exact or best-effort discussion navigation into the viewer without opening its composer. */
  function viewLine(line: CodeLocation) {
    setFocus({ ...line, request: Date.now() });
    props.onClosePanel();
  }

  /** Biff threads share the same navigation but keep their own reply composer. */
  function openBiffThread(selection: CommentSelection) {
    viewLine(selection.line);
    local.open(selection);
  }

  /** Start moving a saved review comment, from the overview or the comments browser. */
  function reanchorPendingComment(id: string) {
    setReanchoring({ kind: "pendingComment", id });
    props.onClosePanel();
  }

  /** Attach the published thread being re-anchored at the open composer's line. */
  function attachPublishedThread() {
    if (!active || reanchoring?.kind !== "thread") return;
    if (!pullRequestThreads.canReanchor(reanchoring.githubId)) return;
    pullRequestThreads.reanchorThread(reanchoring.githubId, active.line);
    setReanchoring(undefined);
    setActive(undefined);
  }

  const readThread = reads.threads.find((entry) => entry.id === composer.thread?.id);
  const composerContent =
    active &&
    (readThread && readThread.pendingCommentIndex === undefined ? (
      <GitHubCommentThread
        key={readThread.id}
        pr={props.pr}
        selection={active}
        thread={readThread}
        reads={reads}
        onClose={() => setActive(undefined)}
        conversation={conversation}
        onResolve={resolveComment}
        onReanchor={
          !readThread.kind && pullRequestThreads.canReanchor(readThread.comments[0].id)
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
        pr={props.pr}
        selection={active}
        thread={composer.thread}
        reads={reads}
        body={composer.body}
        onBodyChange={composer.setBody}
        stale={composer.stale}
        saving={composer.saving}
        locked={pendingReview.publishing}
        onClose={() => setActive(undefined)}
        onSaveComment={composer.saveComment}
        onSaveReviewComment={composer.saveReviewComment}
        onDeleteReviewComment={composer.deleteReviewComment}
        onSaveLocalComment={composer.saveLocalComment}
        onCommentChanged={conversation.refresh}
        onAttachThread={reanchoring?.kind === "thread" ? attachPublishedThread : undefined}
      />
    ));

  return (
    <>
      {comparisonChanged && props.updateTarget && (
        <UpdateNotice target={props.updateTarget} unsent={composer.unsent} />
      )}
      <LocalDiscussionPanel local={local} />
      {reanchoring?.kind === "pendingComment" && (
        <p role="status">
          Select the new line and press <kbd>c</kbd>, then Save as Review Comment to move your saved
          comment. <button onClick={() => setReanchoring(undefined)}>Cancel re-anchoring</button>
        </p>
      )}
      {reanchoring?.kind === "thread" && (
        <p role="status">
          Select the new line and press <kbd>c</kbd>, then Attach thread here. This moves the thread
          only in Biff.{" "}
          <button onClick={() => setReanchoring(undefined)}>Cancel re-anchoring</button>
        </p>
      )}
      {props.review.patch.trim() ? (
        props.review.commit === "all" ? (
          <Viewer
            review={props.pr}
            historical
            symbolSource={symbolSource}
            reconciliation={props.review.reconciliation}
            comparisonBase={pullRequest.base.sha}
            reviewStateReady={
              !props.review.reconciliation ||
              (Boolean(conversation.data) && local.ready && pendingReview.loaded)
            }
            progressHead={pullRequest.head.sha}
            patch={props.review.patch}
            source={props.source}
            focus={focus}
            comments={{
              inlineThreads: visibleThreads,
              threads: commentThreads,
              content: active?.embedded
                ? composerContent
                : local.activeThreadId && <BiffThreadComposer local={local} />,
              activeId: active?.embedded ? active.threadId : local.activeThreadId,
              onRead: (thread) => {
                if (thread.id.startsWith("local:")) local.markRead(thread);
                else reads.markRead(thread);
              },
              onResolve: resolveComment,
              activityKeys: [conversation.activityKey, local.activityKey],
              onOpen: openComments,
              onOpenFollowUpThread: openFollowUpThread,
              followUpThreadsReady: Boolean(conversation.data) && local.ready,
            }}
            loadDiffFiles={loadDiffFiles}
            whitespaceHidden
          />
        ) : (
          <Viewer
            symbolSource={symbolSource}
            patch={props.review.patch}
            source={props.source}
            loadDiffFiles={loadDiffFiles}
            whitespaceHidden
          />
        )
      ) : (
        <div className="empty-state">
          <h2>No changes</h2>
          <p>This revision has an empty diff.</p>
        </div>
      )}
      {props.panelOpen === "overview" && (
        <PullRequestOverview
          pr={props.pr}
          pullRequest={pullRequest}
          status={props.status}
          onClose={props.onClosePanel}
          onMarkReviewed={props.onMarkReviewed}
          pendingReview={pendingReview}
          onSubmitted={() => {
            conversation.refresh();
            props.onReviewSubmitted();
          }}
          onReanchor={reanchorPendingComment}
        />
      )}
      {props.panelOpen === "comments" && (
        <PullRequestComments
          pr={props.pr}
          pullRequest={pullRequest}
          conversation={conversation}
          local={local}
          pendingComments={pendingReview.content.comments}
          onOpenPendingComment={(selection) => {
            setActive({ ...selection, embedded: false });
            props.onClosePanel();
          }}
          onReanchorPendingComment={reanchorPendingComment}
          unreadOnly={new URLSearchParams(window.location.search).get("comments") === "unread"}
          onGoToCode={viewLine}
          onClose={props.onClosePanel}
          onChooseLine={(id) => {
            setReanchoring({ kind: "thread", githubId: id });
            props.onClosePanel();
          }}
        />
      )}
      {!active?.embedded && composerContent}
    </>
  );
}

/**
 * Offer to reload when the PR gets a new head or base, once nothing unsaved would be lost.
 *
 * The button stays disabled while a write is in flight or failed, or while a line comment has
 * unsent text.
 */
function UpdateNotice(props: { target: HTMLElement; unsent: boolean }) {
  const saves = useSyncExternalStore(
    (listener) => writeEntries.subscribe(listener),
    () => writeEntries.getSnapshot(),
  );
  const unsaved = saves.some((entry) => entry.status !== "saved");
  const message = unsaved
    ? "Finish saving or retry failed saves before reloading. Your saved comments are kept."
    : props.unsent
      ? "Save or clear your line-comment drafts before reloading. Your saved comments are kept."
      : "Reload to review the latest code. Your saved comments are kept.";

  /** Keep in-flight writes and browser-only line drafts intact; reload only after their owner saves them. */
  function reloadReview() {
    if (writeEntries.getSnapshot().some((entry) => entry.status !== "saved") || props.unsent)
      return;
    window.location.reload();
  }

  return createPortal(
    <span className="pr-update-notice" role="status" aria-label="PR update" title={message}>
      <button type="button" disabled={unsaved || props.unsent} onClick={reloadReview}>
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6" />
          <path d="M8 7v4m0-7v.5" />
        </svg>
        Update available
      </button>
      <span className="sr-only">{message}</span>
    </span>,
    props.target,
  );
}

/** Carry an inbox comment's source coordinate into the newly mounted review. */
function initialCommentFocus(): (CodeLocation & { request: number }) | undefined {
  const query = new URLSearchParams(window.location.search);
  const path = query.get("path");
  const line = Number(query.get("line"));
  const side = query.get("side");
  if (path && Number.isSafeInteger(line) && line > 0 && (side === "LEFT" || side === "RIGHT"))
    return { path, line, side, approximate: query.get("approximate") === "1", request: Date.now() };
}
