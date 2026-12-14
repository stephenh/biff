import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "wouter";
import type { PullRequestRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import {
  BiffThreadComposer,
  type LocalDiscussion,
  useLocalDiscussion,
} from "../discussions/LocalDiscussion";
import { useConversation } from "../discussions/useConversation";
import { pullRequestSources, usePullRequestDiff } from "../pullRequests/usePullRequestDiff";
import { ActivityIndicator } from "../resources/ActivityIndicator";
import { useResource } from "../resources/resource";
import { useResourceEvents } from "../resources/resourceEvents";
import { trpc } from "../resources/trpc";
import { useDocumentTitle } from "../ui/reactHooks";
import { useAgentSession } from "../workingCopies/WorkingCopyCollaboration";
import { HunkReader, type MobileDiff } from "./HunkReader";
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

/** Follow the agent's snapshots while keeping drafts attached to the original line. */
export function MobileSession(props: { id: string }) {
  const { session, error } = useAgentSession(props.id);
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
      local={local}
    />
  );
}

/** Open all changes by PR identity, without requiring a checkout or agent session. */
export function MobilePullRequest(props: { pr: PullRequestRef }) {
  const pr = props.pr;
  const { data, error } = usePullRequestDiff(pr);
  const conversation = useConversation(pr);
  const local = useLocalDiscussion(
    data && pr,
    { commitId: data?.pr.head.sha, baseCommitId: data?.pr.base.sha },
    conversation.data?.viewer,
    conversation.refresh,
  );
  const diff = data && {
    review: pr,
    head: data.pr.head.sha,
    snapshotId: `${data.pr.base.sha}:${data.pr.head.sha}`,
    patch: data.patch,
    desktop: `/pr/${reviewAlias(pr)}`,
    load: pullRequestSources(pr, data).loadDiffFiles,
  };
  const title = `#${pr.number} ${pr.repo.split("/")[1]}`;
  return <MobileReader title={title} error={error} diff={diff} local={local} />;
}

/** Keep navigation and connection recovery available even before the diff arrives. */
function MobileReader(props: {
  title: string;
  error?: string;
  diff?: MobileDiff;
  local: LocalDiscussion;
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
        {props.diff && (
          <button aria-pressed={discussion} onClick={() => setDiscussion(!discussion)}>
            {discussion ? "Back to code" : `Threads · ${props.local.allThreads.length}`}
          </button>
        )}
        <MobileActions />
      </div>
      {props.error && <p role="alert">{props.error} Open Activity to retry.</p>}
      {!props.diff && !props.error && <p role="status">Loading review…</p>}
      {props.diff && (
        <ReviewContent diff={props.diff} local={props.local} discussion={discussion} />
      )}
    </main>
  );
}

/** Standalone windows lack a browser reload button for picking up new releases. */
function MobileActions() {
  return (
    <>
      <button
        className="mobile-reload"
        aria-label="Reload Biff"
        onClick={() => window.location.reload()}
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M20 11a8 8 0 1 0-.7 4.4M20 5v6h-6" />
        </svg>
      </button>
      <ActivityIndicator global />
    </>
  );
}

/**
 * Keep the reader mounted so switching to threads preserves the scroll position.
 *
 * When the reviewer chooses a new line for a draft, show the diff even from the threads list.
 */
function ReviewContent(props: { diff: MobileDiff; local: LocalDiscussion; discussion: boolean }) {
  const local = props.local;
  const choosing = local.active?.choosing;
  const showThreads = props.discussion && !choosing;
  return (
    <>
      {choosing && (
        <p>
          Tap the new line. <button onClick={() => local.chooseLine(false)}>Back to draft</button>
        </p>
      )}
      {showThreads && (
        <section className="mobile-threads" inert={Boolean(local.active)}>
          <h2>Threads</h2>
          {!local.allThreads.length && <p>Tap a line in the diff to start a thread.</p>}
          {local.allThreads.map((thread) => (
            <button
              key={thread.id}
              onClick={() => local.open({ threadId: thread.id, line: thread.location })}
            >
              <span>
                {thread.location.path}:{thread.location.line} {thread.outdated && " · Outdated"}{" "}
                {thread.resolved && " · Resolved"}
              </span>
              {Boolean(thread.unreadCount) && <b>{thread.unreadCount} unread</b>}
              <strong>{thread.comments.at(-1)?.body}</strong>
            </button>
          ))}
        </section>
      )}
      <div className="mobile-code" hidden={showThreads}>
        <HunkReader diff={props.diff} local={local} />
      </div>
      <BiffThreadComposer local={local} docked />
    </>
  );
}
