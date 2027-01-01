import { Link } from "wouter";
import { shippedFor, type InboxPR } from "../../shared/inbox/inbox";
import type { PrUserAction } from "../../shared/prs/prUserState";
import {
  PullRequestStatusIndicators,
  reviewLabel,
} from "../pullRequests/PullRequestStatusIndicators";
import { UnreadThreadBadge } from "../discussions/UnreadThreadBadge";

/** Show one PR in an inbox, with its status badges and the triage menu. */
export function InboxRow(props: {
  pr: InboxPR;
  onAct(action: PrUserAction): void;
  onDiscussion(view: "overview" | "comments", unreadOnly: boolean): void;
}) {
  const pr = props.pr;
  const archived = pr.personal.archived || Boolean(pr.autoArchivedAt);
  const snoozed = pr.personal.snoozeUntil > Date.now();
  return (
    <article className={`pr-card ${pr.unreadThreads > 0 ? "pr-unread" : ""}`} data-pr-id={pr.id}>
      <div className="pr-summary">
        <div>
          <span
            className={`badge ${pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open"}`}
          >
            {pr.state === "MERGED"
              ? "Merged"
              : pr.state === "CLOSED"
                ? "Closed"
                : pr.isDraft
                  ? "Draft"
                  : "Open"}
          </span>
          <Link className="card-title" href={`/pr/${pr.repository.nameWithOwner}/${pr.number}`}>
            {pr.title}
          </Link>
          <PullRequestStatusIndicators
            status={pr.status}
            repository={pr.repository.nameWithOwner}
            number={pr.number}
          />
          {pr.unreadThreads > 0 && (
            <button
              className="unread-thread-trigger"
              onClick={() => props.onDiscussion("comments", true)}
              aria-label={`${pr.unreadThreads} unread threads on PR ${pr.number}`}
            >
              <UnreadThreadBadge count={pr.unreadThreads} />
            </button>
          )}
        </div>
        <p className="muted">
          {pr.repository.nameWithOwner} #{pr.number} · {pr.author.login} ·{" "}
          {pr.createdAt ? `Opened ${age(Date.parse(pr.createdAt))}` : "Opened date unknown"} ·
          Updated {age(Date.parse(pr.updatedAt))}
        </p>
        <div className="inbox-badges">
          {archived && <span>Archived</span>}
          {pr.waitingOnAuthor && (
            <span>
              Waiting on author
              {pr.waitingSince ? ` · reviewed ${age(Date.parse(pr.waitingSince))}` : ""}
              {/* Unread threads put a waiting PR in Todo, so say why it's there. */}
              {pr.unreadThreads > 0
                ? ` · ${pr.unreadThreads} unread thread${pr.unreadThreads === 1 ? "" : "s"}`
                : ""}
            </span>
          )}
          {pr.shipped && pr.mergedAt !== undefined && Date.now() < pr.mergedAt + shippedFor && (
            <span>
              {shippedLabel(pr.shipped)} · merged {age(pr.mergedAt)}
              {/* Unread threads also put a shipped PR in Todo, so say why it's there. */}
              {pr.unreadThreads > 0
                ? ` · ${pr.unreadThreads} unread thread${pr.unreadThreads === 1 ? "" : "s"}`
                : ""}
            </span>
          )}
          {pr.status && (
            <>
              <span>{reviewLabel(pr.status)}</span>
              {pr.status.checks !== "Failing" && <span>CI: {pr.status.checks}</span>}
            </>
          )}
          {pr.refreshError && <span title={pr.refreshError}>Refresh failed</span>}
          {pr.followUpCount > 0 && (
            <Link
              className="follow-up-active"
              href={`/pr/${pr.repository.nameWithOwner}/${pr.number}?followUp=first`}
            >
              {pr.followUpCount} follow-ups
            </Link>
          )}
          {snoozed && (
            <span>Snoozed until {new Date(pr.personal.snoozeUntil).toLocaleString()}</span>
          )}
        </div>
      </div>
      <div className="inbox-row-actions">
        <a
          href={`/pr/${pr.repository.nameWithOwner}/${pr.number}`}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open PR ${pr.number} in new tab`}
        >
          ↗
        </a>
        <details>
          <summary aria-label={`Actions for PR ${pr.number}`}>•••</summary>
          <div className="inbox-menu">
            <button
              onClick={(event) => {
                event.currentTarget.closest("details")!.open = false;
                props.onDiscussion("overview", false);
              }}
            >
              PR overview
            </button>
            <button
              onClick={(event) => {
                event.currentTarget.closest("details")!.open = false;
                props.onDiscussion("comments", false);
              }}
            >
              Review comments
            </button>
            {snoozed ? (
              <button onClick={() => props.onAct("unsnooze")}>Unsnooze</button>
            ) : (
              <button onClick={() => props.onAct("snooze")}>Snooze for 1 day</button>
            )}
            <button
              title={
                archived
                  ? "Restore in Biff without re-requesting a GitHub review"
                  : "Archive in Biff and remove your GitHub review request"
              }
              onClick={() => props.onAct(archived ? "restore" : "archive")}
            >
              {archived ? "Restore to inbox" : "Archive"}
            </button>
          </div>
        </details>
      </div>
    </article>
  );
}

/**
 * What I left undone when the PR merged. I.e. "Shipped without your review · 2 open follow-ups"
 * when both apply, and "Shipped with 1 open follow-up" for follow-ups alone.
 */
function shippedLabel(shipped: NonNullable<InboxPR["shipped"]>): string {
  const count = shipped.missedFollowUps;
  const followUps = `${count} open follow-up${count === 1 ? "" : "s"}`;
  if (!shipped.missedRequest) return `Shipped with ${followUps}`;
  return count > 0 ? `Shipped without your review · ${followUps}` : "Shipped without your review";
}

/** Relative times update as local snapshots are polled, even when GitHub is offline. */
export function age(timestamp: number) {
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  return minutes < 1
    ? "just now"
    : minutes < 60
      ? `${minutes}m ago`
      : minutes < 1440
        ? `${Math.floor(minutes / 60)}h ago`
        : `${Math.floor(minutes / 1440)}d ago`;
}
