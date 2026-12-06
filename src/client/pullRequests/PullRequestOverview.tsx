import { useRef, useState, useSyncExternalStore } from "react";
import type { PullRequest, PullRequestStatus, ReviewSubmission } from "../../shared/types";
import type { ReviewDraft, ReviewDraftState } from "../discussions/reviewDraft";
import type { PullRequestRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { trpc } from "../resources/trpc";
import { MentionTextarea } from "../ui/MentionTextarea";
import { OverviewDialog } from "./OverviewDialog";
import { Markdown } from "../ui/Markdown";
import { backgroundWrite, writeEntries } from "../resources/backgroundWrite";
import { ReReviewNotice } from "./PullRequestStatusIndicators";
import { useActivity } from "../resources/activity";
import { activityKeys } from "../resources/activityKeys";

/** PR metadata and review submission stay separate from browsing comment threads. */
export function PullRequestOverview(props: {
  pr: PullRequestRef;
  pullRequest: PullRequest;
  status?: PullRequestStatus;
  draftState: ReviewDraftState;
  /** Acknowledge new changes in Biff only; whoever owns `status` hides the pill immediately. */
  onMarkReviewed(head: string): void;
  onClose(): void;
  onSubmitted?(): void;
  onReanchor?(id: string): void;
}) {
  const draft = props.draftState.draft;
  const setDraft = props.draftState.setDraft;
  const locked = props.draftState.publishing;
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const submitting = useRef(false);
  const alias = reviewAlias(props.pr);
  const submissionKey = activityKeys.githubReview(alias);
  const writes = useSyncExternalStore(
    (listener) => writeEntries.subscribe(listener),
    () => writeEntries.getSnapshot(),
  );
  const busy =
    starting ||
    locked ||
    writes.some((entry) => entry.activityKey === submissionKey && entry.status === "saving");
  const stale = !props.draftState.loaded;
  const included = draft.comments.filter((comment) => !comment.needsReanchoring);

  /** Each review action submits the same draft with its explicit GitHub outcome. */
  async function submitReview(event: ReviewSubmission["event"]) {
    if (submitting.current) return;
    submitting.current = true;
    setStarting(true);
    setError("");
    try {
      const sent = structuredClone({
        ...draft,
        commitId: props.pullRequest.head.sha,
        baseCommitId: props.pullRequest.base.sha,
        comments: included,
      });
      const submission = await submissionId(alias, event, sent);
      // One Activity entry per PR: a new submission replaces an earlier failed one, so that
      // failure's Retry cannot publish words the reader has since changed.
      backgroundWrite({
        id: submissionKey,
        activityKey: submissionKey,
        label: `Submit review ${props.pullRequest.number}`,
        send: () =>
          props.draftState.publish(async () => {
            await props.draftState.flush();
            await trpc.pr.submitReview.mutate({
              pr: props.pr,
              ...sent,
              event,
              submissionId: submission.id,
            });
            props.draftState.acknowledge(sent);
            try {
              if (localStorage.getItem(submission.key) === submission.id)
                localStorage.removeItem(submission.key);
            } catch {
              /* Publication is acknowledged even if browser cleanup fails. */
            }
            props.onSubmitted?.();
            window.dispatchEvent(new CustomEvent("biff-review-submitted", { detail: alias }));
          }),
      });
      props.onClose();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setStarting(false);
      submitting.current = false;
    }
  }

  useActivity({
    activityKey: activityKeys.reviewDraftLoad(alias),
    label: "Load review draft",
    loading: !props.draftState.loaded,
    error: props.draftState.storageError,
    retry: () => void props.draftState.retryLoad(),
  });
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
        activityKeys.reviewDraftLoad(alias),
        startKey,
        props.draftState.activityKey,
        submissionKey,
        activityKeys.reviewChanges(),
        activityKeys.mentions(alias),
      ]}
      busy={starting}
      onClose={props.onClose}
    >
      <ReReviewNotice status={props.status} />
      <p className="muted">
        {props.pullRequest.user.login} · {props.pullRequest.state} · {props.pullRequest.head.ref} →{" "}
        {props.pullRequest.base.ref}
      </p>
      <Markdown className="pr-description" body={props.pullRequest.body || "No description."} />
      <section className="review-compose">
        <h3>Your review</h3>
        {draft.comments.some((comment) => comment.needsReanchoring) && (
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
            value={draft.body}
            disabled={locked}
            onValueChange={(body) => setDraft((current) => ({ ...current, body }))}
          />
        </label>
        {draft.comments.map((entry, index) => (
          <div className="draft-comment" key={index}>
            <div className="card-actions">
              <span>
                {entry.path}:{entry.line} · {entry.side}
                {entry.needsReanchoring ? " · Needs a new location" : ""}
              </span>
              {entry.needsReanchoring && props.onReanchor && entry.id && (
                <button disabled={locked} onClick={() => props.onReanchor?.(entry.id!)}>
                  Choose new line
                </button>
              )}
              <button
                disabled={locked}
                onClick={() =>
                  setDraft((current) => ({
                    ...current,
                    comments: current.comments.filter((_, item) => item !== index),
                  }))
                }
              >
                Remove
              </button>
            </div>
            <MentionTextarea
              pr={props.pr}
              label={`Draft comment ${index + 1}`}
              value={entry.body}
              disabled={locked}
              onValueChange={(body) =>
                setDraft((current) => ({
                  ...current,
                  comments: current.comments.map((item, itemIndex) =>
                    itemIndex === index ? { ...item, body } : item,
                  ),
                }))
              }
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
              disabled={busy || stale || (!draft.body.trim() && !included.length)}
              onClick={() => void submitReview("COMMENT")}
            >
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M3.5 3h9A1.5 1.5 0 0 1 14 4.5v6a1.5 1.5 0 0 1-1.5 1.5H6l-4 2V4.5A1.5 1.5 0 0 1 3.5 3Z" />
              </svg>
              Comment
            </button>
            <button
              className="review-approve"
              disabled={busy || stale || included.length !== draft.comments.length}
              onClick={() => void submitReview("APPROVE")}
            >
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="m3 8 3.5 3.5L13 5" />
              </svg>
              Approve
            </button>
            <button
              className="review-request-changes"
              disabled={busy || stale || (!draft.body.trim() && !included.length)}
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

/** Recover the same publication after a lost response, including after a browser or service restart. */
async function submissionId(
  alias: string,
  event: ReviewSubmission["event"],
  draft: ReviewDraft,
): Promise<{ id: string; key: string }> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([
        event,
        draft.body,
        draft.comments.map((comment) => [comment.id, comment.body]),
      ]),
    ),
  );
  const hash = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  const key = `biff:review-submission:${alias}:${hash}`;
  const existing = localStorage.getItem(key);
  if (existing) return { id: existing, key };
  const id = crypto.randomUUID();
  localStorage.setItem(key, id);
  return { id, key };
}
