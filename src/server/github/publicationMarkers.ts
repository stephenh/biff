import { createHash } from "node:crypto";
import type { GitHubComment } from "../../shared/discussions/githubComments";
import type { PendingComment, ReviewSubmission } from "../../shared/discussions/pendingReview";

/**
 * The hidden marker ending a published comment's body, which a retry finds to recover a lost receipt.
 *
 * The groups hold the thread ID, message ID and optional digest of the original pending text.
 */
const publicationMarkerSuffix =
  /(?:^|\r?\n\r?\n)<!-- biff:([a-f0-9-]+):([a-f0-9-]+)(?::([a-f0-9]{64}))? -->\s*$/;

/** When Biff edits a comment, it keeps the original marker so retries can still find the submission. */
export function editedBody(original: string, body: string): string {
  const marker = original.match(publicationMarkerSuffix)?.[0];
  return marker ? `${body}\n\n${marker.trim()}` : body;
}

/**
 * Give a pending comment the same marker whether Biff posts it immediately or in a review.
 * When the comment ID doubles as the submission ID, the digest distinguishes edits to that draft.
 */
export function markedInlineBody(
  comment: Pick<PendingComment, "id" | "body">,
  submissionId?: string,
): string {
  // A missing or different comment ID can't identify this submission. Use the submission ID
  // alone in both slots, or leave the body unchanged if the caller omitted it.
  if (!comment.id || comment.id !== submissionId) return withMarker(comment.body, submissionId);
  return `${comment.body}\n\n${publicationMarker(comment.id, comment.id, comment.body)}`;
}

/**
 * Build the hidden receipt Biff uses to find a submission after a lost response.
 *
 * A thread reply uses the thread and message IDs. A review or immediate post repeats its submission ID.
 * Supplying `pendingBody` adds a digest of the original text after the two IDs.
 */
export function publicationMarker(
  threadId: string,
  messageId: string,
  pendingBody?: string,
): string {
  const version = pendingBody === undefined ? "" : `:${bodyDigest(pendingBody)}`;
  return `<!-- biff:${threadId}:${messageId}${version} -->`;
}

/**
 * Check the original text by digest, even if someone later edited the visible comment.
 * Older receipts lack a digest, so compare the visible text instead.
 */
export function matchesSubmittedText(published: string, expected: string): boolean {
  const digest = published.match(publicationMarkerSuffix)?.[3];
  return digest
    ? digest === bodyDigest(expected)
    : withoutPublicationMarker(published) === expected;
}

/** The SHA-256 digest always takes 64 hexadecimal characters, regardless of the comment size. */
export function bodyDigest(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

/** The Biff thread and message named by a published body's marker, if it has one. */
export function publicationMarkerIds(
  body: string,
): { threadId: string; messageId: string } | undefined {
  const match = body.match(publicationMarkerSuffix);
  return match ? { threadId: match[1], messageId: match[2] } : undefined;
}

/**
 * Recover a submitted review on the same commit that includes every comment and matches
 * any requested summary, approval or request for changes.
 *
 * If GitHub already has a comment but the review doesn't match, throw before a write to
 * prevent duplicate posts. During recovery, return `undefined` for that partial match.
 * If none of the comments match, return `undefined` in either case.
 */
export function findReviewByComments(
  reviews: GitHubComment[],
  comments: GitHubComment[],
  submission: ReviewSubmission,
  beforeWrite: boolean,
): GitHubComment | undefined {
  const roots = comments.filter((entry) => !entry.in_reply_to_id);
  const matches = submission.comments.map((comment) =>
    comment.id
      ? findByMarker(roots, publicationMarker(comment.id, comment.id), comment.body)
      : undefined,
  );
  if (!matches.some(Boolean)) return;

  // GitHub groups a standalone post under an empty COMMENTED review. An explicit Biff review
  // with no visible summary still has a hidden submission marker in its raw body.
  const reviewId = matches[0]?.pull_request_review_id;
  const receipt = reviews.find((review) => review.id === reviewId);
  if (
    receipt &&
    receipt.commit_id === submission.commitId &&
    receipt.state !== "PENDING" &&
    (receipt.state !== "COMMENTED" || receipt.body?.trim()) &&
    matches.every((entry) => entry?.pull_request_review_id === receipt.id) &&
    (submission.event !== "APPROVE" || receipt.state === "APPROVED") &&
    (submission.event !== "REQUEST_CHANGES" || receipt.state === "CHANGES_REQUESTED") &&
    (!submission.body.trim() || stripPublicationMarker(receipt).body === submission.body)
  )
    return receipt;

  if (beforeWrite)
    throw new Error(
      "GitHub already has a comment in this review. Refresh before submitting the remaining review.",
    );
}

/**
 * Find the first comment whose IDs match `marker`, which callers supply without a digest.
 * Only check the submitted text when the caller supplies `expectedBody`.
 */
export function findByMarker(
  comments: GitHubComment[],
  marker: string,
  expectedBody?: string,
): GitHubComment | undefined {
  return comments.find((comment) => {
    const body = comment.body ?? "";
    const ids = publicationMarkerIds(body);
    return (
      ids &&
      publicationMarker(ids.threadId, ids.messageId) === marker &&
      (expectedBody === undefined || matchesSubmittedText(body, expectedBody))
    );
  });
}

/** `body` with the hidden marker for `submissionId` appended, or `body` alone without one. */
export function withMarker(body: string, submissionId: string | undefined): string {
  return submissionId === undefined
    ? body
    : `${body}\n\n${publicationMarker(submissionId, submissionId)}`;
}

/** The comment with its hidden publication marker removed, for display. GitHub keeps the marker. */
export function stripPublicationMarker(comment: GitHubComment): GitHubComment {
  return { ...comment, body: withoutPublicationMarker(comment.body ?? "") };
}

/** A published body without its hidden receipt marker, as the reader wrote it. */
export function withoutPublicationMarker(body: string): string {
  return body.replace(publicationMarkerSuffix, "");
}
