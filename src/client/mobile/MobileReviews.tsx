import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import type { PullRequestDiff } from "../../shared/pullRequests/pullRequests";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import {
  BiffThreadComposer,
  type LocalDiscussion,
  useLocalDiscussion,
} from "../discussions/LocalDiscussion";
import { ReloadButton } from "../ui/ReloadButton";
import { usePullRequestDiscussion } from "../discussions/usePullRequestDiscussion";
import { pullRequestSources, usePullRequestDiff } from "../pullRequests/usePullRequestDiff";
import { PullRequestUpdateNotice } from "../pullRequests/PullRequestUpdateNotice";
import { ActivityIndicator } from "../resources/ActivityIndicator";
import { useResource } from "../resources/resource";
import { useResourceEvents } from "../resources/resourceEvents";
import { trpc } from "../resources/trpc";
import { useDocumentTitle } from "../ui/reactHooks";
import { useAgentSession } from "../workingCopies/WorkingCopyCollaboration";
import { HunkReader, MobileThread, type MobileComments, type MobileDiff } from "./HunkReader";
import "./mobile.css";

/** The mobile inbox lists agent sessions rather than repositories. */
export function MobileReviews() {
  useDocumentTitle("Agent reviews");
  const reviews = useResource({
    key: "agent-reviews",
    label: "Load agent reviews",
    load: (signal) => trpc.agentSessions.dashboard.query(undefined, { signal }),
  });

  // A reviewer can return here before the last approval finishes saving.
  useResourceEvents(reviews.refreshQuiet, "biff-progress");

  return (
    <main className="mobile-reviews mobile-inbox">
      <div className="mobile-bar">
        <h1>Agent reviews</h1>
        <MobileActions />
      </div>
      {reviews.loading && !reviews.data && <p role="status">Loading reviews…</p>}
      {reviews.error && <p role="alert">Couldn’t load reviews. Reload Biff to retry.</p>}
      {reviews.data?.length === 0 && (
        <p>
          No active reviews. Run <code>/biff</code> in OpenCode to start one.
        </p>
      )}
      {reviews.data?.map((review) => (
        <Link className="mobile-session" key={review.id} href={`/mobile/${review.id}`}>
          <span>{review.name}</span>
          <time dateTime={review.updatedAt}>
            {new Date(review.updatedAt).toLocaleString(undefined, {
              month: "short",
              day: "numeric",
              hour: "numeric",
              minute: "2-digit",
            })}
          </time>
          <strong>{review.title}</strong>
          <span>
            {review.total
              ? `${review.reviewed} of ${review.total} ${review.total === 1 ? "hunk" : "hunks"} reviewed`
              : "No reviewable hunks"}
          </span>
          {review.unread > 0 && (
            <b>
              {review.unread} unread {review.unread === 1 ? "reply" : "replies"}
            </b>
          )}
          {review.total > 0 && (
            <progress aria-label="Hunks reviewed" value={review.reviewed} max={review.total} />
          )}
        </Link>
      ))}
      <Link className="mobile-desktop" href="/workspaces">
        Open full Biff
      </Link>
    </main>
  );
}

/**
 * Show an agent's review on a phone. The reader chooses when to load the agent's edits, as
 * `useAgentSession` describes.
 */
export function MobileSession(props: { id: string }) {
  const { session, update, error } = useAgentSession(props.id);
  const snapshot = session?.snapshot;
  const local = useLocalDiscussion(
    session && { workingCopy: session.snapshot.workingCopy.id, id: session.reviewId },
    {
      commitId: snapshot?.selected.commit_id,
      baseCommitId: snapshot?.base?.commit_id,
      session: snapshot,
    },
    undefined,
  );
  const diff: MobileDiff | undefined = snapshot && {
    review: {
      workingCopy: snapshot.workingCopy.id,
      id: snapshot.reviewKey || snapshot.selected.change_id,
    },
    head: snapshot.selected.commit_id,
    snapshotId: snapshot.snapshotId,
    patch: snapshot.patch,
    desktop: `/workspaces/${snapshot.workingCopy.id}?review=${props.id}`,
    load: (file) =>
      trpc.workingCopies.contents.mutate({
        id: snapshot.workingCopy.id,
        commit: snapshot.selected.commit_id,
        path: file.name,
        base: snapshot.changes === "all" ? snapshot.base?.commit_id : undefined,
      }),
  };
  return (
    <MobileReader
      title={snapshot?.workingCopy.name ?? "Agent review"}
      error={error}
      diff={diff}
      comments={mobileComments(local)}
      update={update}
    >
      <BiffThreadComposer local={local} docked />
    </MobileReader>
  );
}

/** Open all changes by PR identity, without requiring a checkout or agent session. */
export function MobilePullRequest(props: { pr: PullRequestRef }) {
  const pr = props.pr;
  const { data, error } = usePullRequestDiff(pr);
  const title = `#${pr.number} ${pr.repo.split("/")[1]}`;
  if (!data) return <MobileReader title={title} error={error} />;
  return <MobilePRContent key={reviewAlias(pr)} title={title} pr={pr} review={data} />;
}

/** Dock the same PR composer as the full diff, keeping local and AI replies in their threads. */
function MobilePRContent(props: { title: string; pr: PullRequestRef; review: PullRequestDiff }) {
  const { pr, review: data } = props;
  const discussion = usePullRequestDiscussion(pr, data, { docked: true });
  const { local } = discussion;
  const diff = {
    review: pr,
    head: data.pr.head.sha,
    snapshotId: `${data.pr.base.sha}:${data.pr.head.sha}`,
    patch: data.patch,
    desktop: `/pr/${reviewAlias(pr)}`,
    load: pullRequestSources(pr, data).loadDiffFiles,
  };
  return (
    <MobileReader
      title={props.title}
      diff={diff}
      comments={mobileComments(local, discussion)}
      update={
        <PullRequestUpdateNotice
          pr={pr}
          pullRequest={data.pr}
          latest={discussion.pendingReview.content}
          unsent={discussion.composer.unsent}
        />
      }
    >
      {discussion.unsentEdits}
      {discussion.composerContent ?? <BiffThreadComposer local={local} docked />}
    </MobileReader>
  );
}

/**
 * Pin a draft to the code only while Biff can locate its line in the current snapshot.
 *
 * The mobile list shows line threads. The full diff handles review summaries and moving drafts.
 */
function mobileComments(
  local: LocalDiscussion,
  pr?: ReturnType<typeof usePullRequestDiscussion>,
): MobileComments {
  const composer = pr?.composer;
  const active = composer?.active ?? local.active;
  const outdated =
    composer?.needsReanchoring ||
    composer?.thread?.outdated ||
    (local.thread && local.lineThread(local.thread).outdated);
  const line =
    local.active?.choosing || local.needsLine || local.locating || outdated
      ? undefined
      : (composer?.active?.line ?? local.line);
  return {
    active,
    line,
    threads: pr?.visibleThreads ?? local.threads,
    allThreads: pr
      ? pr.commentThreads.filter(
          (thread) => !thread.kind && !thread.pendingComment?.needsReanchoring,
        )
      : local.allThreads,
    open: pr?.open ?? local.open,
    chooseLine: local.chooseLine,
  };
}

/** Keep navigation and connection recovery available even before the diff arrives. */
function MobileReader(props: {
  title: string;
  error?: string;
  diff?: MobileDiff;
  comments?: MobileComments;
  /** The update notice, which replaces the title. Empty while the reader has the latest diff. */
  update?: ReactNode;
  children?: ReactNode;
}) {
  const [discussion, setDiscussion] = useState(false);
  const reader = useRef<HTMLElement>(null);
  useDocumentTitle(props.title);

  // Mobile keyboards can shrink and pan only the visual viewport, leaving 100dvh unchanged.
  useLayoutEffect(() => {
    function fit() {
      const screen = window.visualViewport;
      if (!reader.current || screen?.scale !== 1) return;
      reader.current.style.height = `${screen.height}px`;
      reader.current.style.top = `${screen.offsetTop}px`;
    }
    const screen = window.visualViewport;
    if (!screen) return;
    fit();
    screen.addEventListener("resize", fit);
    screen.addEventListener("scroll", fit);
    return () => {
      screen.removeEventListener("resize", fit);
      screen.removeEventListener("scroll", fit);
    };
  }, []);
  return (
    <main ref={reader} className="mobile-reviews mobile-reader">
      <div className="mobile-bar">
        <Link href="/mobile">‹ Reviews</Link>
        <strong>{props.title}</strong>
        {props.update}
        {props.diff && props.comments && (
          <button aria-pressed={discussion} onClick={() => setDiscussion(!discussion)}>
            {discussion ? "Back to code" : `Threads · ${props.comments.allThreads.length}`}
          </button>
        )}
        <MobileActions />
      </div>
      {props.error && <p role="alert">{props.error} Open Activity to retry.</p>}
      {!props.diff && !props.error && <p role="status">Loading review…</p>}
      {props.diff && props.comments && (
        <ReviewContent diff={props.diff} comments={props.comments} discussion={discussion} />
      )}
      {props.children}
    </main>
  );
}

/** The buttons at the right end of the mobile header. */
function MobileActions() {
  return (
    <>
      <ReloadButton />
      <ActivityIndicator global />
    </>
  );
}

/**
 * Keep the reader mounted so switching to threads preserves the scroll position.
 *
 * When the reviewer chooses a new line for a draft, show the diff even from the threads list.
 */
function ReviewContent(props: { diff: MobileDiff; comments: MobileComments; discussion: boolean }) {
  const comments = props.comments;
  const choosing = comments.active?.choosing;
  const showThreads = props.discussion && !choosing;
  return (
    <>
      {choosing && (
        <p>
          Tap the new line.{" "}
          <button onClick={() => comments.chooseLine(false)}>Back to draft</button>
        </p>
      )}
      {showThreads && (
        <section className="mobile-threads" inert={Boolean(comments.active)}>
          <h2>Threads</h2>
          {!comments.allThreads.length && <p>Tap a line in the diff to start a thread.</p>}
          {comments.allThreads.map((thread) => (
            <MobileThread key={thread.id} thread={thread} comments={comments} showPath />
          ))}
        </section>
      )}
      <div className="mobile-code" hidden={showThreads}>
        <HunkReader diff={props.diff} comments={comments} />
      </div>
    </>
  );
}
