import { type } from "arktype";
import type { GitHubComment } from "../../shared/discussions/githubComments";
import type { PendingReview, ReviewSubmission } from "../../shared/discussions/pendingReview";
import { saveReviewReceipt } from "../pullRequests/conversationImport";
import { queryHasPullRequest } from "../pullRequests/pullRequestStore";
import { insertUserStateIfMissing } from "../inbox/inboxStore";
import { clearPublishedPendingReview, readPendingReview } from "./pendingReviews";
import { reviewReconciliation, waitForReviewState } from "../reviews/reconciliationJobs";
import { captureSinceReview, recordSinceReview } from "../progress/sinceReview";
import { CommitSha, PendingCommentInput, SubmissionId } from "../trpc/schemas";
import { procedure } from "../trpc/init";
import { findOrCreateReviewId, findReviewId, PullRequestRef } from "../trpc/refs";
import { queryReviewByAlias } from "../reviews/reviewStore";
import { prAlias, reviewAlias } from "../../shared/reviewAlias";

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
    .query(async (options): Promise<PendingReview> => {
      const storage = options.ctx.services.storage;
      const alias = reviewAlias(options.input.pr);
      await waitForReviewState(storage, alias);
      if (reviewReconciliation(storage, alias)?.state !== "running")
        await options.ctx.services.threadSync.refresh(
          options.input.pr.repo,
          options.input.pr.number,
        );
      return readPendingReview(storage, await findOrCreateReviewId(options.ctx, options.input.pr));
    }),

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
        event: "'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'",
        ...SubmissionId,
      }),
    )
    .mutation(async (options): Promise<GitHubComment> => {
      const input = options.input;
      const services = options.ctx.services;
      const github = services.github;
      const storage = services.storage;
      const repo = input.pr.repo;
      const number = input.pr.number;
      const alias = prAlias(repo, number);
      if (input.event !== "APPROVE" && !input.body.trim() && input.comments.length === 0)
        throw new Error("Write a review or add an inline comment first");
      const submission: ReviewSubmission = {
        event: input.event,
        body: input.body,
        commitId: input.commitId,
        baseCommitId: input.baseCommitId,
        comments: input.comments,
      };

      const seenChanges = services.inbox.newChangesVersion(alias, submission.commitId);
      let comparison: ReturnType<typeof captureSinceReview>;
      const review = await services.publication.submitReview(
        repo,
        number,
        submission,
        input.submissionId,
        prepareReview,
      );
      // Recovered reviews skip preparation. Record their comparison only if it is still available.
      const captured = comparison ?? (await captureComparison());

      /** Capture the exact comparison the reader saw, even if the base changes during the write. */
      async function captureComparison() {
        if (!submission.baseCommitId) return;
        const reviewed = await findReviewId(options.ctx, input.pr);
        if (reviewed)
          return captureSinceReview(
            storage.db,
            reviewed,
            submission.commitId,
            submission.baseCommitId,
          );
      }

      /** Save the line comments before following their hunks, so a rejected review keeps them. */
      async function prepareReview(): Promise<ReviewSubmission> {
        await waitForReviewState(storage, alias);
        comparison = await captureComparison();
        if (submission.baseCommitId && !comparison)
          throw new Error(
            "The reviewed comparison is no longer current. Refresh the PR before submitting.",
          );
        if (!submission.comments.length) return submission;
        await services.threadSync.savePendingReview(repo, number, submission, true);
        const current = await github.pullRequestDiff(repo, number, "all");
        if (
          current.pr.head.sha !== submission.commitId ||
          (submission.baseCommitId && current.pr.base.sha !== submission.baseCommitId)
        )
          throw new Error(
            "The PR changed. Your comments are saved; review the latest changes before submitting.",
          );
        return {
          ...submission,
          comments: await services.threadSync.submission(repo, number, submission, current),
        };
      }

      // Remove the sent text from the pending review, and record the review for the inbox and for
      // "since review" diffs.
      // GitHub calls came in between, so each step looks the review up again rather than reusing `reviewed`.
      await clearPublishedPendingReview(
        storage,
        await findOrCreateReviewId(options.ctx, input.pr),
        submission,
        review.id,
      );
      services.inbox.recordReview(alias, review, seenChanges);
      // GitHub's review decision may have changed; read it rather than guess.
      void services.prReads.refresh(repo, number);
      if (captured)
        await storage.serialize("review", async () =>
          storage.db.transaction(() => {
            const db = storage.db;
            const current = queryReviewByAlias(db, alias);
            if (!current || !queryHasPullRequest(db, alias)) return;
            saveReviewReceipt(db, alias, review);
            insertUserStateIfMissing(db, alias);
            recordSinceReview(
              db,
              current.id,
              review.user.login,
              review.id,
              submission.commitId,
              captured.base,
              captured.units,
            );
          })(),
        );
      return review;
    }),
};
