import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "wouter";
import type { AgentSession } from "../../shared/agentSession";
import { BiffThreadComposer, useLocalDiscussion } from "../discussions/LocalDiscussion";
import { ActivityIndicator } from "../resources/ActivityIndicator";
import { useResource } from "../resources/resource";
import { useResourceEvents } from "../resources/resourceEvents";
import { trpc } from "../resources/trpc";
import { useDocumentTitle } from "../ui/reactHooks";
import { useAgentSession } from "../workingCopies/WorkingCopyCollaboration";
import { HunkReader } from "./HunkReader";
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

/** Keep navigation and connection recovery available even before a snapshot arrives. */
export function MobileSession(props: { id: string }) {
  const { session, error } = useAgentSession(props.id);
  const [discussion, setDiscussion] = useState(false);
  const reader = useRef<HTMLElement>(null);
  useDocumentTitle(session?.snapshot.workingCopy.name ?? "Agent review");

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
        <strong>{session?.snapshot.workingCopy.name}</strong>
        {session && (
          <button aria-pressed={discussion} onClick={() => setDiscussion(!discussion)}>
            {discussion ? "Back to code" : `Threads · ${session.threads.length}`}
          </button>
        )}
        <MobileActions />
      </div>
      {error && <p role="alert">{error} Open Activity to retry.</p>}
      {!session && !error && <p role="status">Loading review…</p>}
      {session && (
        <SessionReview key={session.reviewId} session={session} discussion={discussion} />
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
 * Keep the discussion and reader mounted as the user switches between code and replies.
 *
 * A new snapshot can move a draft's anchor. The shared discussion hook follows the original line.
 */
function SessionReview(props: { session: AgentSession; discussion: boolean }) {
  const session = props.session;
  const snapshot = session.snapshot;
  const local = useLocalDiscussion(
    { workingCopy: snapshot.workingCopy.id, id: session.reviewId },
    {
      commitId: snapshot.selected.commit_id,
      baseCommitId: snapshot.base?.commit_id,
      session: snapshot,
    },
    undefined,
  );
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
        <HunkReader session={session} local={local} />
      </div>
      <BiffThreadComposer local={local} docked />
    </>
  );
}
