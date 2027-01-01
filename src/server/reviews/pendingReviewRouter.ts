import { type } from "arktype";
import type { GitHubComment } from "../../shared/reviews/githubComments";
import type { PendingReview, ReviewSubmission } from "../../shared/reviews/pendingReviews";
import { submitPrReview } from "../prs/prReviewSubmission";
import { CommitSha, PendingCommentInput, SubmissionId } from "../trpc/schemas";
import { procedure } from "../trpc/init";
import { findOrCreateReviewId, findReviewId, PullRequestRef } from "../trpc/refs";

/** Up to 100 pending comments, each with its own ID, as GitHub's review API accepts them. */
const PendingComments = PendingCommentInput.array()
  .atMostLength(100)
  .narrow((comments, ctx) => {
    const ids = comments.flatMap((comment) => (comment.id ? [comment.id] : []));
    return (
      new Set(ids).size === ids.length || ctx.reject({ message: "Duplicate review comment IDs" })
    );
  });

/** A review summary and its line comments, pinned to the comparison the reader reviewed. */
const ReviewContent = {
  commitId: CommitSha,
  "baseCommitId?": CommitSha,
  body: "string <= 65000",
  comments: PendingComments,
} as const;

/** Procedures for the reader's pending GitHub review on one PR. */
export const pendingReviewRouter = {
  /** The durable pending review, with its comments moved to the PR's current head where they still match. */
  pendingReview: procedure
    .input(type({ pr: PullRequestRef }))
    .query((options): Promise<PendingReview> =>
      options.ctx.services.threadSync.pendingReview(options.input.pr, () =>
        findOrCreateReviewId(options.ctx, options.input.pr),
      ),
    ),

  /**
   * Save the whole pending review.
   *
   * `version` is the browser's edit time, and the server ignores a save older than the stored one.
   */
  savePendingReview: procedure
    .input(
      type({
        pr: PullRequestRef,
        ...ReviewContent,
        version: "number.integer >= 0",
      }),
    )
    .mutation((options): Promise<PendingReview> => {
      const input = options.input;
      const pendingReview: PendingReview = {
        commitId: input.commitId,
        body: input.body,
        comments: input.comments,
        version: input.version,
      };
      return options.ctx.services.threadSync.savePendingReview(
        input.pr.repo,
        input.pr.number,
        pendingReview,
      );
    }),

  /**
   * Submit a GitHub review, then remove what was sent from the pending review and record what the
   * reader reviewed.
   *
   * Line comments are saved and moved to the PR's head first, so a failed submission never loses them.
   * A retried `submissionId` recovers an earlier success instead of submitting twice.
   */
  submitReview: procedure
    .input(
      type({
        pr: PullRequestRef,
        ...ReviewContent,
        "version?": "number.integer >= 0",
        event: "'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'",
        ...SubmissionId,
      }),
    )
    .mutation((options): Promise<GitHubComment> => {
      const input = options.input;
      const submission: ReviewSubmission = {
        version: input.version,
        event: input.event,
        body: input.body,
        commitId: input.commitId,
        baseCommitId: input.baseCommitId,
        comments: input.comments,
      };
      return submitPrReview(options.ctx.services, input.pr, submission, input.submissionId, {
        findReviewId: () => findReviewId(options.ctx, input.pr),
        findOrCreateReviewId: () => findOrCreateReviewId(options.ctx, input.pr),
      });
    }),
};
