import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import type { DiscussionComment, ReviewDraft, ReviewSubmission } from "../../shared/types";
import { PrActivity } from "../prActivity";
import { registerReviewChanges } from "../reviewChanges";
import { acknowledgeReview, readReviewDraft } from "../reviewDrafts";
import { reviewReconciliation, waitForReviewState } from "../reviewReconciliation";
import { captureSinceReview, recordSinceReview } from "../sinceReview";
import { CommitSha, DraftCommentInput, SubmissionId } from "./schemas";
import { procedure } from "./init";
import { findOrCreateReviewId, findReviewId, PullRequestRef } from "./refs";
import { findReview } from "../reviewStore";
import { prAlias, reviewAlias } from "../../shared/reviewAlias";

/** GitHub's receipt for a submitted review, with the saved draft left after removing what was sent. */
export type SubmittedReview = DiscussionComment & { biffDraft?: ReviewDraft };

/** Up to 100 line comments, each with its own draft ID, as GitHub's review API accepts them. */
const DraftComments = DraftCommentInput.array()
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
  comments: DraftComments,
} as const;

/** Procedures for the reader's pending GitHub review on one PR. */
export const prDraftProcedures = {
  /** The durable review draft, with its comments moved to the PR's current head where they still match. */
  reviewDraft: procedure
    .input(type({ pr: PullRequestRef }))
    .query(async (options): Promise<ReviewDraft> => {
      const storage = options.ctx.services.storage;
      const alias = reviewAlias(options.input.pr);
      await waitForReviewState(storage, alias);
      if (reviewReconciliation(storage, alias)?.state !== "running")
        await options.ctx.services.github.syncThreads(
          options.input.pr.repo,
          String(options.input.pr.number),
        );
      return readReviewDraft(storage, await findOrCreateReviewId(options.ctx, options.input.pr));
    }),

  /**
   * Save the whole draft. `version` is the last one this tab saw, so a stale tab cannot overwrite another's edits.
   *
   * `importing` adds a browser-only draft from before drafts were saved in Biff, without replacing saved text.
   */
  saveReviewDraft: procedure
    .input(
      type({
        pr: PullRequestRef,
        ...ReviewContent,
        version: "number.integer >= 0",
        "importing?": "boolean",
      }),
    )
    .mutation((options): Promise<ReviewDraft> => {
      const input = options.input;
      const threadSync = options.ctx.services.github.threadSync;
      if (!threadSync)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Review drafts are unavailable",
        });
      const draft: ReviewDraft = {
        commitId: input.commitId,
        body: input.body,
        comments: input.comments,
        version: input.version,
      };
      return threadSync.saveDraft(
        input.pr.repo,
        String(input.pr.number),
        draft,
        input.importing === true,
      );
    }),

  /**
   * Submit a GitHub review, then remove what was sent from the draft and record what the reader reviewed.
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
    .mutation(async (options): Promise<SubmittedReview> => {
      const input = options.input;
      const services = options.ctx.services;
      const github = services.github;
      const storage = services.storage;
      const repo = input.pr.repo;
      const number = String(input.pr.number);
      const alias = prAlias(repo, number);
      if (input.event !== "APPROVE" && !input.body.trim() && input.comments.length === 0)
        throw new Error("Write a review or add an inline comment first");
      let submission: ReviewSubmission = {
        event: input.event,
        body: input.body,
        commitId: input.commitId,
        baseCommitId: input.baseCommitId,
        comments: input.comments,
      };

      // Capture the reviewed comparison before GitHub sees the review, unless a retry already succeeded.
      const changesReceipt = services.inbox?.reviewChangesReceipt(alias, submission.commitId);
      let sent: ReviewDraft = submission;
      const receipt = input.submissionId
        ? await github.submittedReview(repo, number, input.submissionId, submission)
        : undefined;
      if (!receipt) await waitForReviewState(storage, alias);
      const reviewed = await findReviewId(options.ctx, input.pr);
      const captured =
        submission.baseCommitId && reviewed
          ? captureSinceReview(storage.db, reviewed, submission.commitId, submission.baseCommitId)
          : undefined;
      if (!receipt && submission.baseCommitId && !captured)
        throw new Error(
          "The reviewed comparison is no longer current. Refresh the PR before submitting.",
        );

      // Save line comments first and follow them to the current head, so a rejected review keeps them.
      if (!receipt && github.threadSync && submission.comments.length) {
        await github.threadSync.saveDraft(repo, number, submission, true);
        const current = await github.review(repo, number, "all");
        if (
          current.pr.head.sha !== submission.commitId ||
          (submission.baseCommitId && current.pr.base.sha !== submission.baseCommitId)
        )
          throw new Error(
            "The PR changed. Your comments are saved; review the latest changes before submitting.",
          );
        submission = {
          ...submission,
          comments: await github.threadSync.submission(repo, number, submission, current),
        };
        sent = submission;
      }
      const review =
        receipt ?? (await github.submitReview(repo, number, submission, input.submissionId));

      // Remove the sent text from the draft and record the review for the inbox and "since review" diffs.
      // GitHub calls came in between, so each step looks the review up again rather than reusing `reviewed`.
      await acknowledgeReview(
        storage,
        await findOrCreateReviewId(options.ctx, input.pr),
        sent,
        review.id,
      );
      services.inbox?.recordReview(alias, review, changesReceipt);
      if (captured)
        await storage.serialize("review", async () =>
          storage.db.transaction(() => {
            const db = storage.db;
            const current = findReview(db, alias);
            if (!current || !db.query("SELECT id FROM prs WHERE id=?").get(alias)) return;
            new PrActivity(db).review(alias, review);
            registerReviewChanges(db, alias, review.user.login);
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
      return {
        ...review,
        biffDraft: await readReviewDraft(
          storage,
          await findOrCreateReviewId(options.ctx, input.pr),
        ),
      };
    }),
};
