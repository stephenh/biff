import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation, useSearch } from "wouter";
import { pullRequestSources, usePullRequestDiff } from "./usePullRequestDiff";
import type {
  PullRequestDiff,
  PullRequestStatus,
  StackPosition,
} from "../../shared/pullRequests/pullRequests";
import type { PullRequestRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { useResource, resourceLabel } from "../resources/resource";
import { trpc } from "../resources/trpc";
import { Viewer } from "../viewer/Viewer";
import { PullRequestOverview } from "./PullRequestOverview";
import { PullRequestComments } from "../discussions/PullRequestComments";
import type { CommentSelection } from "../discussions/lineComments";
import { LinkedLocalReview } from "../workingCopies/LocalReviewOptions";
import { useDocumentTitle, useMediaQuery, useTouchInput } from "../ui/reactHooks";
import { LocalDiscussionPanel, BiffThreadComposer } from "../discussions/LocalDiscussion";
import { ActiveTime } from "../progress/ActiveTime";
import { backgroundWrite } from "../resources/backgroundWrite";
import { activities, hasUnsavedWrites, useActivityEntries } from "../resources/activity";
import { activityKeys } from "../resources/activityKeys";
import { PullRequestStack } from "./PullRequestStack";
import { PullRequestStatusIndicators } from "./PullRequestStatusIndicators";
import type { CodeLocation } from "../navigation/navigation";
import { ReviewPage } from "../app/ReviewPage";
import { usePullRequestDiscussion } from "../discussions/usePullRequestDiscussion";
import { openReviewSummaryEvent } from "../navigation/useNavigationShortcuts";

/** Both "overview" and "summary" open the overview. Only "summary" focuses the review draft. */
type PanelOpen = "overview" | "summary" | "comments";

/** One PR view supports the diff, the PR overview, and the shared comment browser. */
export function PullRequestReview(props: { owner: string; repo: string; number: string }) {
  const repository = `${props.owner}/${props.repo}`;
  const pr = { repo: repository, number: Number(props.number) };
  const alias = reviewAlias(pr);
  const commit = new URLSearchParams(useSearch()).get("commit") || "all";
  const [, navigate] = useLocation();
  const resource = usePullRequestDiff(pr, commit);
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
  // Show only the title and a compact stack control when the header is short of space. In a narrow
  // window, most titles need two lines, so the title takes the place of the row below it.
  // An iPad in landscape is wide but short, so the CSS makes the header shorter there. That header
  // has no room for both a two-line title and the row.
  // The top bar's file controls move into their … menu at 1000px too (see `.file-tools-toggle`).
  const narrow = useMediaQuery("(max-width: 1000px)");
  const touch = useTouchInput();
  const compact = narrow || touch;
  const [panelOpen, setPanelOpen] = useState<PanelOpen | undefined>(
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

  useEffect(() => {
    function openSummary() {
      setPanelOpen("summary");
    }
    window.addEventListener(openReviewSummaryEvent, openSummary);
    return () => window.removeEventListener(openReviewSummaryEvent, openSummary);
  }, []);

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

  // The row below the title holds the repository link, the commit picker and the full stack control.
  // The compact header keeps this row, with only the picker, while the reader views one commit. They
  // need the picker to go back to All changes.
  const showMetadata = !compact || commit !== "all";
  const stackControl = stack.data && (
    <PullRequestStack
      compact={compact}
      repository={repository}
      number={props.number}
      stack={stack.data}
      status={status.data}
    />
  );
  return (
    <ReviewPage
      title={
        <>
          {compact && stackControl}
          <div className="pr-review-heading">
            <strong>
              <button
                className="pr-title-button"
                onClick={() => setPanelOpen("overview")}
                title={`${data?.pr.title ? `${data.pr.title}\n\n` : ""}Open PR overview`}
              >
                {data?.pr.title || `PR #${props.number}`}
              </button>
            </strong>
            <PullRequestStatusIndicators
              status={status.data}
              repository={repository}
              number={props.number}
            />
            <span className="pr-update-slot" ref={setUpdateTarget} />
          </div>
          {showMetadata && (
            <div className="review-metadata">
              {!compact && (
                <a
                  className="pr-github-link"
                  href={`https://github.com/${repository}/pull/${props.number}`}
                  target="_blank"
                  rel="noreferrer"
                  title="Open PR on GitHub in a new tab"
                >
                  {repository} #{props.number}
                </a>
              )}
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
              {!compact && stackControl}
            </div>
          )}
        </>
      }
      activeTime={data && <ActiveTime review={pr} head={data.pr.head.sha} />}
      status={data && !resource.loading && <LinkedLocalReview key={resource.version} pr={pr} />}
      actions={<button onClick={() => setPanelOpen("comments")}>Review comments</button>}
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
 * The PR page's diff, comment overlay and review panel, which share its discussion and pending
 * review.
 *
 * Keep PR-level thread coordinates out of single-commit views, where line numbers
 * can describe a different version of the file.
 */
function PullRequestContent(props: {
  pr: PullRequestRef;
  review: PullRequestDiff;
  status?: PullRequestStatus;
  updateTarget: HTMLSpanElement | null;
  panelOpen?: PanelOpen;
  onClosePanel(): void;
  onReviewSubmitted(): void;
  onMarkReviewed(head: string): void;
}) {
  const pullRequest = props.review.pr;
  const discussion = usePullRequestDiscussion(props.pr, props.review, {
    onOpenFromList: openBiffThread,
  });
  const {
    local,
    pendingReview,
    conversation,
    pullRequestThreads,
    composer,
    composerContent,
    reanchoring,
    setReanchoring,
    reads,
  } = discussion;
  const { active, setActive } = composer;
  const [focus, setFocus] = useState<(CodeLocation & { request: number }) | undefined>(
    initialCommentFocus,
  );
  const comparisonChanged = Boolean(
    (pendingReview.content.currentHead &&
      pendingReview.content.currentHead !== pullRequest.head.sha) ||
    (pendingReview.content.currentBase &&
      pendingReview.content.currentBase !== pullRequest.base.sha),
  );
  const { loadDiffFiles, symbolSource } = pullRequestSources(props.pr, props.review);

  /** Outdated GitHub discussions remain accessible even when their line no longer exists. */
  function openFollowUpThread(id: string) {
    props.onClosePanel();
    if (id.startsWith("local:")) {
      local.openFollowUp(id);
      return;
    }
    const target = pullRequestThreads.threads.find(
      (entry) => `github:${entry.comments[0]?.id}` === id,
    );
    if (target) {
      if (!target.outdated) viewLine(target.location);
      setActive({ threadId: target.id, line: target.location });
    }
  }

  /** Close the overview so it cannot cover a line's floating composer. */
  function openComments(selection: CommentSelection) {
    props.onClosePanel();
    discussion.open(selection);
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

  return (
    <>
      {comparisonChanged && props.updateTarget && (
        <UpdateNotice target={props.updateTarget} unsent={composer.unsent} />
      )}
      <LocalDiscussionPanel local={local} />
      {discussion.unsentEdits}
      {reanchoring?.kind === "pendingComment" && (
        <p role="status">
          Select the new line and press <kbd>c</kbd>, then Add to Review to move your saved comment.{" "}
          <button onClick={() => setReanchoring(undefined)}>Cancel re-anchoring</button>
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
            focus={focus}
            comments={{
              inlineThreads: discussion.visibleThreads,
              threads: discussion.commentThreads,
              choosingLine: Boolean(reanchoring),
              hasLineDraft: composer.hasLineDraft,
              content: active?.embedded
                ? composerContent
                : local.activeThreadId && <BiffThreadComposer local={local} />,
              activeId: active?.embedded ? active.threadId : local.activeThreadId,
              onRead: (thread) => {
                if (thread.id.startsWith("local:")) local.markRead(thread);
                else reads.markRead(thread);
              },
              onResolve: discussion.resolveComment,
              activityKeys: [conversation.activityKey, local.activityKey],
              onOpen: openComments,
              onOpenFollowUpThread: openFollowUpThread,
              followUpThreadsReady: Boolean(conversation.data) && local.ready,
            }}
            loadDiffFiles={loadDiffFiles}
          />
        ) : (
          <Viewer
            symbolSource={symbolSource}
            patch={props.review.patch}
            loadDiffFiles={loadDiffFiles}
          />
        )
      ) : (
        <div className="empty-state">
          <h2>No changes</h2>
          <p>This revision has an empty diff.</p>
        </div>
      )}
      {(props.panelOpen === "overview" || props.panelOpen === "summary") && (
        <PullRequestOverview
          focusSummary={props.panelOpen === "summary"}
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
          reviewThreads={pullRequestThreads}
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
  const unsaved = hasUnsavedWrites(useActivityEntries());
  const message = unsaved
    ? "Finish saving or retry failed saves before reloading. Your saved comments are kept."
    : props.unsent
      ? "Save or clear your line-comment drafts before reloading. Your saved comments are kept."
      : "Reload to review the latest code. Your saved comments are kept.";

  /**
   * Reload the page, but only when every write has saved and every line comment was sent, so
   * nothing typed is lost.
   */
  function reloadReview() {
    if (hasUnsavedWrites(activities.getSnapshot()) || props.unsent) return;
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
