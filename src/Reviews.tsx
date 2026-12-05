import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useLocation, useSearch } from "wouter";
import type { GitHubReview, LocalReview, PullRequestStatus, StackPosition } from "../shared/types";
import { useResource, resourceLabel } from "./api";
import { trpc } from "./trpc";
import { SearchControlTarget, Viewer } from "./Viewer";
import type { ViewerProps } from "./Viewer";
import type { FileDiffContentsLoader } from "@pierre/diffs";
import { PullRequestOverview } from "./PullRequestOverview";
import { PullRequestComments } from "./PullRequestComments";
import { GitHubCommentThread } from "./GitHubCommentThread";
import { GitHubViewer } from "./GitHubViewer";
import { useReviewDraft } from "./reviewDraft";
import { CommentOverlay } from "./CommentOverlay";
import type { CommentSelection, LineThread } from "./lineComments";
import { LinkedLocalReview, LocalReviewOptions } from "./LocalReviewOptions";
import {
  LocalDiscussionButton,
  LocalDiscussionPanel,
  LocalThreadComposer,
  useLocalDiscussion,
} from "./LocalDiscussion";
import { useCommentReads } from "./useCommentReads";
import { ReviewProgressTarget } from "./ReviewProgress";
import { ActiveTime } from "./ActiveTime";
import { backgroundWrite, writeReceipts } from "./backgroundWrite";
import {
  buildDiscussionThreads,
  buildThreads,
  resolveConversationThread,
} from "./githubCommentThreads";
import { useConversation } from "./useConversation";
import { ActivityStatus } from "./ActivityStatus";
import { PullRequestStack } from "./PullRequestStack";
import { PullRequestStatusIndicators } from "./PullRequestStatusIndicators";
import type { CodeLocation } from "./navigation";
import { commentPublications } from "./commentPublications";
import { BiffBrand, ReviewNavigation } from "./ShellNavigation";
import type { PullRequestRef, WorkspaceReviewRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";

interface ComposerBody {
  body: string;
}
interface CommentSubmission {
  entry?: ComposerBody;
  body: string;
  id: string;
}

/** Local review URLs carry the workspace and revision, including mutable @ and @-. */
export function WorkingCopyReview(props: { id: string }) {
  const search = useSearch();
  const revision = new URLSearchParams(search).get("rev") || "all";
  const resource = useResource<LocalReview>({
    key: `workspaces/${props.id}/review?${search}`,
    label: "Load review",
    load: (signal) =>
      trpc.workspaces.review.query(workspaceReviewQuery(props.id, search), { signal }),
  });
  return (
    <WorkspaceReviewView
      id={props.id}
      revision={revision}
      data={resource.data}
      loading={resource.loading}
      error={resource.error}
    />
  );
}

/** One workspace view owns navigation, source loading, and progress, with optional collaboration controls. */
export function WorkspaceReviewView(props: {
  id: string;
  revision: string;
  data?: LocalReview;
  loading?: boolean;
  error?: string;
  controls?: ReactNode;
  children?: ReactNode;
  viewer?: Pick<
    ViewerProps,
    | "inlineThreads"
    | "commentThreads"
    | "commentContent"
    | "activeCommentId"
    | "onResolveComment"
    | "commentScopes"
    | "onReadComment"
    | "onOpenComments"
    | "onOpenFollowUpThread"
    | "followUpThreadsReady"
  >;
}) {
  const [, navigate] = useLocation();
  const data = props.data;
  const revision = props.revision;
  const [searchControlTarget, setSearchControlTarget] = useState<HTMLSpanElement | null>(null);
  const [reviewProgressTarget, setReviewProgressTarget] = useState<HTMLDivElement | null>(null);
  // Progress belongs to the logical review, or to the change itself before it has one.
  const review: WorkspaceReviewRef | undefined = data && {
    workspace: props.id,
    id: data.progressScope || data.selected.change_id,
  };
  // Discussions, active time, and symbols need a logical review.
  const logical = data?.identity ? review : undefined;
  const local = useLocalDiscussion(props.viewer ? undefined : logical, {
    commitId: data?.selected.commit_id,
    baseCommitId: data?.base?.commit_id,
  });

  /** Keep the review range when inspecting an individual commit. */
  function selectRange(bookmark: string, changes = "all") {
    const query = new URLSearchParams({ bookmark, changes });
    // Keep descendant commits selectable when changing the base or commit of an inferred range.
    if (data?.followWorkingCopy && bookmark === data.bookmark) query.set("follow", "1");
    navigate(`/workspaces/${props.id}?${query}`);
  }

  useReviewTitle(
    data ? data.bookmark || `${revision} · ${data.selected.change_id.slice(0, 8)}` : "Working copy",
  );

  return (
    <SearchControlTarget.Provider value={searchControlTarget}>
      <ReviewProgressTarget.Provider value={reviewProgressTarget}>
        <section className="review-page">
          <div className="source-toolbar">
            <BiffBrand />
            <div className="review-title">
              <strong>
                {data?.tip ? (
                  <select
                    className="review-title-select"
                    aria-label={data.workspace.vcs === "git" ? "Branch" : "Bookmark"}
                    value={data.bookmark || ""}
                    onChange={(event) => selectRange(event.target.value)}
                  >
                    <option value="">@</option>
                    {data.bookmarks?.map((name) => (
                      <option key={name}>{name}</option>
                    ))}
                  </select>
                ) : (
                  <select
                    className="review-title-select"
                    aria-label={data?.workspace.vcs === "git" ? "Git revision" : "JJ revision"}
                    value={revision}
                    onChange={(event) =>
                      navigate(
                        `/workspaces/${props.id}?rev=${encodeURIComponent(event.target.value)}`,
                      )
                    }
                  >
                    <option value="@">
                      @ · {data?.workspace.vcs === "git" ? "working tree" : "working commit"}
                    </option>
                    <option value="@-">
                      @- · {data?.workspace.vcs === "git" ? "HEAD" : "previous commit"}
                    </option>
                    {data?.revisions.map((entry) => (
                      <option key={entry.commit_id} value={entry.change_id}>
                        {entry.change_id.slice(0, 8)} ·{" "}
                        {entry.description.trim().split("\n")[0] || "(no description)"}
                      </option>
                    ))}
                    {revision !== "@" &&
                      revision !== "@-" &&
                      !data?.revisions.some((entry) => entry.change_id === revision) && (
                        <option value={revision}>{revision}</option>
                      )}
                  </select>
                )}
              </strong>
              <div className="review-metadata">
                <span className="muted">{data?.workspace.name || "Working copy"}</span>
                {data?.tip && (
                  <select
                    className="review-range-select"
                    aria-label="Changes"
                    title="Choose all changes or an individual commit"
                    value={data.changes}
                    onChange={(event) => {
                      // The new viewer resumes at its first unreviewed hunk; release the select so review shortcuts reach it.
                      event.currentTarget.blur();
                      selectRange(data.bookmark || "", event.target.value);
                    }}
                  >
                    <option value="all">All changes</option>
                    {data.revisions.map((entry) => (
                      <option key={entry.commit_id} value={entry.change_id}>
                        {entry.change_id.slice(0, 8)} ·{" "}
                        {entry.description.trim().split("\n")[0] || "(no description)"}
                      </option>
                    ))}
                  </select>
                )}
                {(data?.tip || revision === "all") && (
                  <span className="muted" title={data?.base?.commit_id}>
                    Base: {data?.baseLabel || "automatic"}
                  </span>
                )}
                {data && (
                  <span
                    className="muted"
                    title={
                      data.workingTree
                        ? "Live files checked by modification time"
                        : data.selected.commit_id
                    }
                  >
                    {data.workingTree ? "Working tree" : data.selected.commit_id.slice(0, 8)}
                  </span>
                )}
              </div>
            </div>
            <div className="review-progress-slot" ref={setReviewProgressTarget} />
            <div className="review-toolbar-actions">
              {data && logical && <ActiveTime review={logical} head={data.selected.commit_id} />}
              <span ref={setSearchControlTarget} />
              {props.controls}
              <LocalDiscussionButton local={local} />
              {data?.identity && logical && (
                <LocalReviewOptions key={data.identity.id} snapshot={data} review={logical} />
              )}
            </div>
            <ReviewNavigation />
          </div>
          {!data && <LoadState loading={Boolean(props.loading)} error={props.error} />}
          {data && (
            <PatchViewer
              symbolSource={
                logical
                  ? {
                      review: logical,
                      head: data.selected.commit_id,
                      base: data.changes === "all" ? data.base?.commit_id : undefined,
                    }
                  : undefined
              }
              reconciliation={data.reconciliation}
              comparisonBase={data.base?.commit_id}
              historical={Boolean(logical && data.changes === "all" && !data.baseOverride)}
              reviewStateReady={
                !data.reconciliation || !data.identity || Boolean(props.viewer) || local.ready
              }
              key={`${props.id}:${data.selected.commit_id}:${data.base?.commit_id}:${data.changes}`}
              inlineThreads={local.threads}
              commentThreads={local.allThreads}
              commentContent={local.activeThreadId && <LocalThreadComposer local={local} />}
              activeCommentId={local.activeThreadId}
              onReadComment={local.markRead}
              onResolveComment={local.resolveThread}
              commentScopes={[local.scope]}
              onOpenComments={data.identity ? local.open : undefined}
              onOpenFollowUpThread={(id) => {
                if (id.startsWith("local:")) local.openFollowUp(id);
                else if (data.identity?.pr)
                  navigate(`/pr/${data.identity.pr}?followUp=${encodeURIComponent(id)}`);
              }}
              {...props.viewer}
              review={review}
              progressHead={data.selected.commit_id}
              patch={data.patch}
              source={`${data.workspace.name} · ${data.tip ? data.bookmark || "@" : revision} · ${data.selected.description.trim() || "(no description)"}`}
              loadDiffFiles={(file) =>
                trpc.workspaces.contents.mutate({
                  id: props.id,
                  commit: data.selected.commit_id,
                  base: data.changes === "all" ? data.base?.commit_id : undefined,
                  path: file.name,
                })
              }
            />
          )}
          <LocalDiscussionPanel local={local} />
          {props.children}
        </section>
      </ReviewProgressTarget.Provider>
    </SearchControlTarget.Provider>
  );
}

/** One PR view supports the diff, a metadata overview, and the shared comment browser. */
export function PullRequestReview(props: { owner: string; repo: string; number: string }) {
  const repository = `${props.owner}/${props.repo}`;
  const pr = { repo: repository, number: Number(props.number) };
  const alias = reviewAlias(pr);
  const commit = new URLSearchParams(useSearch()).get("commit") || "all";
  const [, navigate] = useLocation();
  const resource = useResource<GitHubReview>({
    key: `${alias}/review?commit=${encodeURIComponent(commit)}`,
    label: resourceLabel("Load review", pr),
    load: (signal) => trpc.pr.review.query({ pr, commit }, { signal }),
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
  const [searchControlTarget, setSearchControlTarget] = useState<HTMLSpanElement | null>(null);
  const [reviewProgressTarget, setReviewProgressTarget] = useState<HTMLDivElement | null>(null);
  const data = resource.data;

  useReviewTitle(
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
    // The overview reports this write under the scope the inbox uses for the same action.
    backgroundWrite({
      scope: "review-changes",
      label: `Mark changes reviewed · ${repository} #${props.number}`,
      send: async () => {
        await trpc.inbox.acknowledgeChanges.mutate({ pr, head, version });
      },
      failed: status.refreshQuiet,
    });
  }

  return (
    <SearchControlTarget.Provider value={searchControlTarget}>
      <ReviewProgressTarget.Provider value={reviewProgressTarget}>
        <section className="review-page">
          <div className="source-toolbar">
            <BiffBrand />
            <div className="review-title">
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
            </div>
            <div className="review-progress-slot" ref={setReviewProgressTarget} />
            <div className="review-toolbar-actions">
              {data && <ActiveTime review={pr} head={data.pr.head.sha} />}
              {data && !resource.loading && <LinkedLocalReview key={resource.version} pr={pr} />}
              <span ref={setSearchControlTarget} />
              <button onClick={() => setPanelOpen("overview")}>PR overview</button>
              <button onClick={() => setPanelOpen("comments")}>Review comments</button>
            </div>
            <ReviewNavigation />
          </div>
          {!data && <LoadState loading={resource.loading} error={resource.error} />}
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
        </section>
      </ReviewProgressTarget.Provider>
    </SearchControlTarget.Provider>
  );
}

/**
 * Share discussion and review drafts between the diff, overlay, and summary panel.
 *
 * Keep PR-level thread coordinates out of single-commit views, where line numbers
 * can describe a different version of the file.
 */
function PullRequestContent(props: {
  pr: PullRequestRef;
  review: GitHubReview;
  status?: PullRequestStatus;
  source: string;
  updateTarget: HTMLSpanElement | null;
  panelOpen?: "overview" | "comments";
  onClosePanel(): void;
  onReviewSubmitted(): void;
  onMarkReviewed(head: string): void;
}) {
  const alias = reviewAlias(props.pr);
  const draftState = useReviewDraft(props.pr, props.review.pr.head.sha, props.review.pr.base.sha);
  const conversation = useConversation(props.pr);
  const [focus, setFocus] = useState<(CodeLocation & { request: number }) | undefined>(
    initialCommentFocus,
  );
  const [active, setActive] = useState<CommentSelection>();
  const [reanchorId, setReanchorId] = useState<string>();
  const [reanchorGitHub, setReanchorGitHub] = useState<number>();
  const [bodies, setBodies] = useState<Record<string, ComposerBody>>({});
  const submissions = useRef(new Map<string, CommentSubmission>());
  const stale = draftState.draft.commitId !== props.review.pr.head.sha;
  const comparisonChanged = Boolean(
    (draftState.draft.currentHead && draftState.draft.currentHead !== props.review.pr.head.sha) ||
    (draftState.draft.currentBase && draftState.draft.currentBase !== props.review.pr.base.sha),
  );
  const saves = useSyncExternalStore(
    (listener) => writeReceipts.subscribe(listener),
    () => writeReceipts.getSnapshot(),
  );
  const unsaved = saves.some((entry) => entry.status !== "saved");
  const unsent = Object.values(bodies).some((entry) => entry.body.trim());
  const updateMessage = unsaved
    ? "Finish saving or retry failed saves before reloading. Your saved comments are kept."
    : unsent
      ? "Save or clear your line-comment drafts before reloading. Your saved comments are kept."
      : "Reload to review the latest code. Your saved comments are kept.";
  const savedAttachments = useMemo(
    () =>
      new Map(
        (conversation.data?.inline ?? [])
          .filter((comment) => comment.biffAttachment)
          .map((comment) => [String(comment.id), comment.biffAttachment!]),
      ),
    [conversation.data],
  );
  const threads = useMemo(() => {
    const current = conversation.data
      ? {
          ...conversation.data,
          inline: conversation.data.inline.map((comment) => {
            const attachment = comment.biffAttachment;
            return attachment
              ? {
                  ...comment,
                  biffAttachment: {
                    ...attachment,
                    matched:
                      attachment.matched &&
                      attachment.commitId === props.review.pr.head.sha &&
                      attachment.baseCommitId === props.review.pr.base.sha,
                  },
                }
              : comment;
          }),
        }
      : undefined;
    return buildThreads(current, draftState.draft.comments);
  }, [
    conversation.data,
    draftState.draft.comments,
    props.review.pr.head.sha,
    props.review.pr.base.sha,
  ]);
  const discussionThreads = useMemo(
    () => buildDiscussionThreads(conversation.data, threads, props.review.pr.user.login),
    [conversation.data, threads, props.review.pr.user.login],
  );
  const thread = discussionThreads.find((entry) => entry.id === active?.threadId);
  const bodyKey = active
    ? `${active.line.path}:${active.line.side}:${active.line.line}:${active.threadId ?? "new"}`
    : "";
  const bodyEntry = bodies[bodyKey];
  const body = bodyEntry?.body ?? (thread?.draftIndex !== undefined ? thread.comments[0].body : "");
  const loadDiffFiles: FileDiffContentsLoader = loadContents;
  const symbolSource = {
    review: props.pr,
    head: props.review.commit === "all" ? props.review.pr.head.sha : props.review.commit,
    base: props.review.pr.base.sha,
    single: props.review.commit !== "all",
  };
  const local = useLocalDiscussion(
    props.review.commit === "all" ? props.pr : undefined,
    { commitId: props.review.pr.head.sha, baseCommitId: props.review.pr.base.sha },
    conversation.refresh,
    openLocalThread,
  );
  const reads = useCommentReads(props.pr, discussionThreads, conversation.data?.commentReads);
  const inlineReads = useMemo(
    () =>
      reads.threads.filter(
        (entry) => entry.id.startsWith("comment-") || entry.id.startsWith("draft-"),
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

  /** Keep in-flight writes and browser-only line drafts intact; reload only after their owner saves them. */
  function reloadReview() {
    if (writeReceipts.getSnapshot().some((entry) => entry.status !== "saved") || unsent) return;
    window.location.reload();
  }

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
      head: props.review.commit === "all" ? props.review.pr.head.sha : props.review.commit,
      base: props.review.pr.base.sha,
      single: props.review.commit !== "all",
      path: file.name,
      oldPath: file.prevName ?? file.name,
    });
  }

  /** Close the overview so it cannot cover a line's floating composer. */
  function openComments(selection: CommentSelection) {
    props.onClosePanel();
    if (selection.threadId?.startsWith("local:")) local.open(selection);
    else {
      if (reanchorId && !selection.threadId) {
        const comment = draftState.draft.comments.find((entry) => entry.id === reanchorId);
        if (comment)
          setBodies((current) => ({
            ...current,
            [`${selection.line.path}:${selection.line.side}:${selection.line.line}:new`]: {
              body: comment.body,
            },
          }));
      }
      setActive(selection);
    }
  }

  /** Local threads and GitHub threads each save their resolution to their own owner. */
  function resolveComment(thread: LineThread, resolved: boolean, complete = false) {
    if (thread.id.startsWith("local:")) local.resolveThread(thread, resolved);
    else resolveConversationThread(props.pr, conversation, thread, resolved, complete);
  }

  /** Carry exact or best-effort discussion navigation into the viewer without opening its composer. */
  function viewLine(line: CodeLocation) {
    setFocus({ ...line, request: Date.now() });
    props.onClosePanel();
  }

  /** Local threads share the same navigation but retain their local reply composer. */
  function openLocalThread(selection: CommentSelection) {
    viewLine(selection.line);
    local.open(selection);
  }

  /** A review comment remains private in the shared browser draft until submission. */
  function saveReviewComment() {
    if (!active || stale || !body.trim()) return;
    const existing = reanchorId
      ? draftState.draft.comments.find((entry) => entry.id === reanchorId)
      : thread?.draftIndex === undefined
        ? undefined
        : draftState.draft.comments[thread.draftIndex];
    const comment = {
      ...existing,
      ...active.line,
      body,
      commitId: props.review.pr.head.sha,
      baseCommitId: props.review.pr.base.sha,
      needsReanchoring: false,
      ...(reanchorId ? { reanchor: true, anchor: undefined } : {}),
    };
    draftState.setDraft((current) => ({
      ...current,
      comments: existing
        ? current.comments.map((entry) => (entry.id === existing.id ? comment : entry))
        : [...current.comments, comment],
    }));
    setReanchorId(undefined);
    clearComposer();
    setActive(undefined);
  }

  /** Remove only this saved draft; publication and other staged comments are unchanged. */
  function deleteReviewComment() {
    if (thread?.draftIndex === undefined) return;
    const comment = draftState.draft.comments[thread.draftIndex];
    if (!comment?.id) return;
    draftState.setDraft((current) => ({
      ...current,
      comments: current.comments.filter((entry) => entry.id !== comment.id),
    }));
    clearComposer();
    setActive(undefined);
  }

  /**
   * Move only Biff's attachment immediately; GitHub IDs, replies, and resolution remain unchanged.
   *
   * The server rejects the move if the attachment it holds is no longer the one shown here, such
   * as after a move in another tab; the failure then reloads the conversation.
   */
  function attachPublishedThread() {
    if (!active || reanchorGitHub === undefined) return;
    const id = reanchorGitHub;
    const expected = savedAttachments.get(String(id));
    if (!expected) return;
    const location = {
      ...active.line,
      commitId: props.review.pr.head.sha,
      baseCommitId: props.review.pr.base.sha,
      matched: true,
    };
    conversation.mutate(
      `Thread ${id} · ${location.path}:${location.line}`,
      (current) =>
        current && {
          ...current,
          inline: current.inline.map((comment) =>
            comment.id === id ? { ...comment, biffAttachment: location } : comment,
          ),
        },
      async () => {
        await trpc.pr.reanchorThread.mutate({
          pr: props.pr,
          path: location.path,
          line: location.line,
          side: location.side,
          commitId: location.commitId,
          baseCommitId: location.baseCommitId,
          githubId: id,
          expected,
        });
        conversation.refresh();
      },
    );
    setReanchorGitHub(undefined);
    setActive(undefined);
  }

  /**
   * Return to the review immediately and publish an immutable submission in the background.
   *
   * Keep the draft until GitHub acknowledges it. Identity checks prevent an older submission
   * from clearing text typed into a reopened composer while its request was still pending.
   */
  function saveComment() {
    if (!active || !body.trim()) return;
    const key = bodyKey;
    const entry = bodyEntry;
    const text = body;
    const line = { ...active.line };
    const head = props.review.pr.head.sha;
    const savedComment =
      thread?.draftIndex === undefined ? undefined : draftState.draft.comments[thread.draftIndex];
    let submission = submissions.current.get(key);
    if (!submission || submission.entry !== entry || submission.body !== text) {
      submission = { entry, body: text, id: crypto.randomUUID() };
      submissions.current.set(key, submission);
    }
    const requestId = submission.id;
    const reviewComment = {
      ...savedComment,
      ...line,
      body: text,
      id: savedComment?.id ?? requestId,
      commitId: head,
      baseCommitId: props.review.pr.base.sha,
    };
    draftState.setDraft((current) => ({
      ...current,
      comments: current.comments.some((entry) => entry.id === reviewComment.id)
        ? current.comments.map((entry) => (entry.id === reviewComment.id ? reviewComment : entry))
        : [...current.comments, reviewComment],
    }));
    const viewer = conversation.data?.viewer ?? "You";
    backgroundWrite({
      id: `github-comments:${alias}:${requestId}`,
      scope: `github-comments:${alias}`,
      label: `Comment ${line.path}:${line.line}`,
      send: async () => {
        commentPublications.add(
          alias,
          requestId,
          "inline",
          { ...line, body: text, user: { login: viewer }, html_url: "", commit_id: head },
          reviewComment.id,
        );
        await draftState.flush();
        const result = await trpc.pr.postInlineComment.mutate({
          pr: props.pr,
          commitId: head,
          comment: reviewComment,
          submissionId: requestId,
        });
        commentPublications.acknowledge(alias, requestId, result);
        draftState.acknowledge(
          { commitId: head, body: "", comments: [reviewComment] },
          result.biffDraft,
        );
        setBodies((current) => {
          if (current[key] !== entry) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
        conversation.refresh();
      },
      failed: () => commentPublications.fail(alias, requestId),
    });
    setActive(undefined);
    active.onSubmitted?.();
  }

  /** Save a PR-side note to the same durable local discussion without a GitHub write. */
  async function saveLocalComment() {
    if (!active || !body.trim()) return;
    await local.create(active, body);
    clearComposer();
    setActive(undefined);
  }

  /** Remove saved text so reopening a review draft reads its latest saved body. */
  function clearComposer() {
    setBodies((current) => {
      const next = { ...current };
      delete next[bodyKey];
      return next;
    });
  }

  const readThread = reads.threads.find((entry) => entry.id === thread?.id);
  const composer =
    active &&
    (readThread && readThread.draftIndex === undefined ? (
      <GitHubCommentThread
        key={readThread.id}
        pr={props.pr}
        selection={active}
        thread={readThread}
        reads={reads}
        onClose={() => setActive(undefined)}
        onChanged={conversation.refresh}
        onResolve={resolveComment}
        onReanchor={
          !readThread.kind && savedAttachments.has(String(readThread.comments[0].id))
            ? () => {
                setReanchorId(undefined);
                setReanchorGitHub(readThread.comments[0].id);
                setActive(undefined);
              }
            : undefined
        }
      />
    ) : (
      <CommentOverlay
        key={bodyKey}
        pr={props.pr}
        selection={active}
        thread={thread}
        reads={reads}
        body={body}
        onBodyChange={(value) =>
          setBodies((current) => ({ ...current, [bodyKey]: { body: value } }))
        }
        stale={stale}
        onClose={() => setActive(undefined)}
        onSaveComment={saveComment}
        onSaveReviewComment={saveReviewComment}
        onDeleteReviewComment={deleteReviewComment}
        onSaveLocalComment={saveLocalComment}
        onCommentChanged={conversation.refresh}
        onAttachThread={reanchorGitHub !== undefined ? attachPublishedThread : undefined}
      />
    ));

  return (
    <>
      {comparisonChanged &&
        props.updateTarget &&
        createPortal(
          <span
            className="pr-update-notice"
            role="status"
            aria-label="PR update"
            title={updateMessage}
          >
            <button type="button" disabled={unsaved || unsent} onClick={reloadReview}>
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="8" cy="8" r="6" />
                <path d="M8 7v4m0-7v.5" />
              </svg>
              Update available
            </button>
            <span className="sr-only">{updateMessage}</span>
          </span>,
          props.updateTarget,
        )}
      <LocalDiscussionPanel local={local} />
      {reanchorId && (
        <p role="status">
          Select the new line and press <kbd>c</kbd>, then Save as Review Comment to move your saved
          comment. <button onClick={() => setReanchorId(undefined)}>Cancel re-anchoring</button>
        </p>
      )}
      {reanchorGitHub !== undefined && (
        <p role="status">
          Select the new line and press <kbd>c</kbd>, then Attach thread here. This moves the thread
          only in Biff.{" "}
          <button onClick={() => setReanchorGitHub(undefined)}>Cancel re-anchoring</button>
        </p>
      )}
      {props.review.patch.trim() ? (
        props.review.commit === "all" ? (
          <GitHubViewer
            symbolSource={symbolSource}
            reconciliation={props.review.reconciliation}
            comparisonBase={props.review.pr.base.sha}
            reviewStateReady={
              !props.review.reconciliation ||
              (Boolean(conversation.data) && local.ready && draftState.loaded)
            }
            pr={props.pr}
            progressHead={props.review.pr.head.sha}
            patch={props.review.patch}
            source={props.source}
            focus={focus}
            inlineThreads={visibleThreads}
            commentThreads={commentThreads}
            commentContent={
              active?.embedded
                ? composer
                : local.activeThreadId && <LocalThreadComposer local={local} />
            }
            activeCommentId={active?.embedded ? active.threadId : local.activeThreadId}
            onReadComment={(thread) => {
              if (thread.id.startsWith("local:")) local.markRead(thread);
              else reads.markRead(thread);
            }}
            onResolveComment={resolveComment}
            commentScopes={[conversation.activity, local.scope]}
            onOpenComments={openComments}
            onOpenFollowUpThread={openFollowUpThread}
            followUpThreadsReady={Boolean(conversation.data) && local.ready}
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
      <ActivityStatus
        scope={`load:${alias}/review-draft`}
        label="Load review draft"
        loading={!draftState.loaded}
        error={draftState.storageError}
        retry={() => void draftState.retryLoad()}
      />
      {props.panelOpen === "overview" && (
        <PullRequestOverview
          pr={props.pr}
          pullRequest={props.review.pr}
          status={props.status}
          onClose={props.onClosePanel}
          onMarkReviewed={props.onMarkReviewed}
          draftState={draftState}
          onSubmitted={() => {
            conversation.refresh();
            props.onReviewSubmitted();
          }}
          onReanchor={(id) => {
            setReanchorGitHub(undefined);
            setReanchorId(id);
            props.onClosePanel();
          }}
        />
      )}
      {props.panelOpen === "comments" && (
        <PullRequestComments
          pr={props.pr}
          pullRequest={props.review.pr}
          conversation={conversation}
          local={local}
          drafts={draftState.draft.comments}
          onOpenDraft={(selection) => {
            setActive({ ...selection, embedded: false });
            props.onClosePanel();
          }}
          onReanchorDraft={(id) => {
            setReanchorGitHub(undefined);
            setReanchorId(id);
            props.onClosePanel();
          }}
          unreadOnly={new URLSearchParams(window.location.search).get("comments") === "unread"}
          onGoToCode={viewLine}
          onClose={props.onClosePanel}
          onChooseLine={(id) => {
            setReanchorId(undefined);
            setReanchorGitHub(id);
            props.onClosePanel();
          }}
        />
      )}
      {!active?.embedded && composer}
    </>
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

/** Empty working commits are normal and should not be reported as invalid patches. */
function PatchViewer(props: ViewerProps & { patch: string; source: string }) {
  if (!props.patch.trim())
    return (
      <div className="empty-state">
        <h2>No changes</h2>
        <p>This revision has an empty diff. Choose another revision or refresh after editing.</p>
      </div>
    );
  return <Viewer {...props} whitespaceHidden />;
}

function LoadState(props: { loading: boolean; error?: string }) {
  if (props.error)
    return <p className="empty-state">This review could not be loaded. Open Activity to retry.</p>;
  return props.loading ? (
    <p className="loading-state" role="status">
      Loading review…
    </p>
  ) : null;
}

/** Keep each review tab identifiable and restore the app title on leaving it. */
function useReviewTitle(title: string) {
  useEffect(() => {
    const previous = document.title;
    document.title = `${title} — Biff`;
    return () => {
      document.title = previous;
    };
  }, [title]);
}

/**
 * Read a local review's options from its page URL.
 *
 * I.e. `?bookmark=` asks for the default bookmark explicitly, while an empty `rev` or `changes` means none.
 */
function workspaceReviewQuery(id: string, search: string) {
  const params = new URLSearchParams(search);
  return {
    id,
    rev: params.get("rev") || undefined,
    bookmark: params.get("bookmark") ?? undefined,
    changes: params.get("changes") || undefined,
    follow: params.get("follow") === "1",
  };
}
