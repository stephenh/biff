import { useEffect, useRef, useState } from "react";
import type { PullRequest, PullRequestStatus } from "../../shared/prs/prs";
import type { ReviewSubmission } from "../../shared/reviews/pendingReviews";
import type { PendingReviewState } from "../reviews/usePendingReview";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { MentionTextarea } from "../ui/MentionTextarea";
import { OverviewDialog } from "./OverviewDialog";
import { Markdown } from "../ui/Markdown";
import { backgroundWrite } from "../resources/backgroundWrite";
import { ReReviewNotice } from "./PullRequestStatusIndicators";
import { useActivity, useActivityEntries } from "../resources/activity";
import { activityKeys } from "../resources/activityKeys";
import { announceReviewEvent } from "../resources/resourceEvents";

/** The PR overview and review submission stay separate from browsing comment threads. */
export function PullRequestOverview(props: {
  pr: PullRequestRef;
  pullRequest: PullRequest;
  status?: PullRequestStatus;
  pendingReview: PendingReviewState;
  focusSummary?: boolean;
  /** Acknowledge new changes in Biff only; whoever owns `status` hides the pill immediately. */
  onMarkReviewed(head: string): void;
  onClose(): void;
  onSubmitted?(): void;
  onReanchor?(id: string): void;
}) {
  const content = props.pendingReview.content;
  const locked = props.pendingReview.publishing;
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const submitting = useRef(false);
  const alias = reviewAlias(props.pr);
  const submissionKey = activityKeys.githubReview(alias);
  const entries = useActivityEntries();
  const busy =
    starting ||
    locked ||
    entries.some(
      (entry) => entry.write && entry.activityKey === submissionKey && entry.status === "saving",
    );
  const stale = !props.pendingReview.loaded;
  const included = props.pendingReview.included;

  const summary = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    // OverviewDialog calls showModal() in its child effect, so the dialog has already taken focus.
    // For g a, move the caret to the end of the draft so the reader can continue typing.
    const field = summary.current;
    if (!props.focusSummary || !field) return;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }, [props.focusSummary]);

  /** Each review action submits the same pending review with its explicit GitHub outcome. */
  async function submitReview(event: ReviewSubmission["event"]) {
    if (submitting.current) return;
    submitting.current = true;
    setStarting(true);
    setError("");
    try {
      const sent = structuredClone({
        ...content,
        event,
        commitId: props.pullRequest.head.sha,
        baseCommitId: props.pullRequest.base.sha,
        comments: included,
      });
      const submission = await submissionId(alias, sent);
      sent.version = submission.version;
      // One Activity entry per PR: a new submission replaces an earlier failed one, so that
      // failure's Retry cannot publish words the reader has since changed.
      backgroundWrite({
        id: submissionKey,
        activityKey: submissionKey,
        label: `Submit review ${props.pullRequest.number}`,
        send: async () => {
          await props.pendingReview.publish(sent, submission.id);
          try {
            if (localStorage.getItem(submission.key) === submission.saved)
              localStorage.removeItem(submission.key);
          } catch {
            // GitHub accepted the review. A browser cleanup failure must not offer Retry.
          }
          props.onSubmitted?.();
          announceReviewEvent("review-submitted", alias);
        },
      });
      props.onClose();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setStarting(false);
      submitting.current = false;
    }
  }

  const startKey = useActivity({
    label: `Submit review #${props.pullRequest.number}`,
    kind: "saving",
    loading: starting,
    error,
  });

  return (
    <OverviewDialog
      title={props.pullRequest.title}
      activityKeys={[
        activityKeys.pendingReviewLoad(alias),
        startKey,
        props.pendingReview.activityKey,
        submissionKey,
        activityKeys.newChanges(),
        activityKeys.mentions(alias),
      ]}
      busy={starting}
      onClose={props.onClose}
    >
      <ReReviewNotice status={props.status} />
      <p className="muted">
        <a
          className="pr-github-link"
          href={props.pullRequest.html_url}
          target="_blank"
          rel="noreferrer"
          title="Open PR on GitHub in a new tab"
        >
          {props.pr.repo} #{props.pr.number}
        </a>{" "}
        · {props.pullRequest.user.login} · {props.pullRequest.state} · {props.pullRequest.head.ref}{" "}
        → {props.pullRequest.base.ref}
      </p>
      <Markdown className="pr-description" body={props.pullRequest.body || "No description."} />
      <section className="review-compose">
        <h3>Your review</h3>
        {content.comments.some((comment) => comment.needsReanchoring) && (
          <p className="error">
            Some comment locations no longer match the current diff. Their text is saved; choose a
            new line to include them in this review. They remain unsent until you do.
          </p>
        )}
        <label>
          Summary
          <MentionTextarea
            pr={props.pr}
            label="Review summary"
            textareaRef={summary}
            value={content.body}
            disabled={locked}
            onValueChange={props.pendingReview.setSummary}
          />
        </label>
        {content.comments.map((entry, index) => (
          <div className="pending-comment" key={index}>
            <div className="card-actions">
              <span>
                {entry.path}:{entry.line} · {entry.side}
                {entry.needsReanchoring ? " · Needs a new location" : ""}
                {props.pendingReview.isPosting(entry.id) ? " · Posting to GitHub" : ""}
              </span>
              {entry.needsReanchoring && props.onReanchor && entry.id && (
                <button disabled={locked} onClick={() => props.onReanchor?.(entry.id!)}>
                  Choose new line
                </button>
              )}
              <button disabled={locked} onClick={() => props.pendingReview.deleteComment(entry)}>
                Remove
              </button>
            </div>
            <MentionTextarea
              pr={props.pr}
              label={`Pending comment ${index + 1}`}
              value={entry.body}
              disabled={locked}
              onValueChange={(body) => props.pendingReview.editComment(entry, body)}
            />
          </div>
        ))}
        <div className="review-submit">
          {included.length > 0 && (
            <p className="review-included">
              {included.length} inline {included.length === 1 ? "comment" : "comments"} included
            </p>
          )}
          <div className="review-submit-actions" role="group" aria-label="Submit review">
            <button
              disabled={busy || stale || (!content.body.trim() && !included.length)}
              onClick={() => void submitReview("COMMENT")}
            >
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M3.5 3h9A1.5 1.5 0 0 1 14 4.5v6a1.5 1.5 0 0 1-1.5 1.5H6l-4 2V4.5A1.5 1.5 0 0 1 3.5 3Z" />
              </svg>
              Comment
            </button>
            <button
              className="review-approve"
              disabled={busy || stale || included.length !== content.comments.length}
              onClick={() => void submitReview("APPROVE")}
            >
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="m3 8 3.5 3.5L13 5" />
              </svg>
              Approve
            </button>
            <button
              className="review-request-changes"
              disabled={busy || stale || (!content.body.trim() && !included.length)}
              onClick={() => void submitReview("REQUEST_CHANGES")}
            >
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M5 3 2 6l3 3M2 6h7a4 4 0 0 1 0 8" />
              </svg>
              Request changes
            </button>
            {props.status?.viewerNewChanges && (
              <button
                aria-label="Mark Reviewed"
                title="Acknowledge new changes in Biff without submitting to GitHub"
                onClick={() => props.onMarkReviewed(props.pullRequest.head.sha)}
              >
                <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="m4 8 2.5 2.5L12 5" />
                  <path d="M13 8v4.5a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1H9" />
                </svg>
                <span className="review-local-label">
                  Mark Reviewed<small>Local only</small>
                </span>
              </button>
            )}
          </div>
        </div>
      </section>
    </OverviewDialog>
  );
}

/**
 * Reuse the ID and original edit version when the review action, summary, comment IDs and text match.
 * A retry after reload can then recover the publication without clearing a newer identical draft.
 */
async function submissionId(
  alias: string,
  content: ReviewSubmission,
): Promise<{ id: string; key: string; saved: string; version?: number }> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([
        content.event,
        content.body,
        content.comments.map((comment) => [comment.id, comment.body]),
      ]),
    ),
  );
  const hash = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  const key = `biff:review-submission:${alias}:${hash}`;
  const existing = localStorage.getItem(key);
  // Older clients stored just the UUID. Keep it so a lost response cannot cause a second post.
  const saved = existing ?? `${crypto.randomUUID()}:${content.version ?? 0}`;
  if (!existing) localStorage.setItem(key, saved);
  const [id, version] = saved.split(":");
  return { id, key, saved, version: version === undefined ? content.version : Number(version) };
}
