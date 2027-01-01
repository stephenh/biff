import type { GitHubComment } from "../../shared/discussions/githubComments";
import type { ReviewSubmission } from "../../shared/discussions/pendingReview";
import { saveReviewReceipt } from "./prReviews";
import { queryHasPullRequest } from "../stores/prStore";
import { insertUserStateIfMissing } from "../stores/prUserStateStore";
import type { PullRequestRef, ReviewId } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import type { Services } from "../daemon/services";
import { clearPublishedPendingReview } from "../discussions/pendingReviews";
import { waitForReviewState } from "../reviews/reconciliationJobs";
import { captureSinceReview, recordSinceReview } from "../progress/sinceReview";
import { queryReviewByAlias } from "../stores/reviewStore";

/** Publish the reader's review or recover a previous submission, then clear only the text GitHub received. */
export async function submitPrReview(
  services: Pick<Services, "storage" | "publication" | "threadSync" | "inbox" | "prSync">,
  pr: PullRequestRef,
  submission: ReviewSubmission,
  submissionId: string | undefined,
  reviews: {
    findReviewId: () => Promise<ReviewId | undefined>;
    findOrCreateReviewId: () => Promise<ReviewId>;
  },
): Promise<GitHubComment> {
  const { storage } = services;
  const { repo, number } = pr;
  const alias = reviewAlias(pr);
  if (submission.event !== "APPROVE" && !submission.body.trim() && submission.comments.length === 0)
    throw new Error("Write a review or add an inline comment first");

  const seenChanges = services.inbox.newChangesVersion(alias, submission.commitId);
  let comparison: ReturnType<typeof captureSinceReview>;
  const review = await services.publication.submitReview(
    repo,
    number,
    submission,
    submissionId,
    prepareReview,
  );
  // Recovered reviews skip preparation. Record their comparison only if it is still available.
  const captured = comparison ?? (await captureComparison());

  // Linking a bookmark can merge the review while GitHub responds. Resolve the alias again so
  // we clear the right draft and the caller can detect a merge between the two lookups.
  await clearPublishedPendingReview(
    storage,
    await reviews.findOrCreateReviewId(),
    submission,
    review.id,
  );
  services.inbox.recordReview(alias, review, seenChanges);
  // GitHub's review decision may have changed; read it rather than guess.
  void services.prSync.refresh(repo, number);
  if (captured)
    await storage.serialize("review", async () =>
      storage.db.transaction(() => {
        const db = storage.db;
        const current = queryReviewByAlias(db, alias);
        // GitHub already accepted the review. If the PR or its alias disappeared while we
        // waited, return that success and skip the whole comparison write to avoid a partial receipt.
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

  /** Capture the exact comparison the reader saw, even if the base changes during the write. */
  async function captureComparison() {
    if (!submission.baseCommitId) return;
    const reviewed = await reviews.findReviewId();
    if (reviewed)
      return captureSinceReview(storage.db, reviewed, submission.commitId, submission.baseCommitId);
  }

  /** Keep the reviewed hunks for the next "since review" diff before a refresh can replace them. */
  async function prepareReview(): Promise<ReviewSubmission> {
    await waitForReviewState(storage, alias);
    comparison = await captureComparison();
    if (submission.baseCommitId && !comparison)
      throw new Error(
        "The reviewed comparison is no longer current. Refresh the PR before submitting.",
      );
    return services.threadSync.prepareReview(repo, number, submission);
  }
}
