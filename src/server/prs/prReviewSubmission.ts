import type { GitHubComment } from "../../shared/reviews/githubComments";
import type { ReviewSubmission } from "../../shared/reviews/pendingReviews";
import { queryPendingReview } from "../stores/pendingReviewStore";
import type { PullRequestRef, ReviewId } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import type { Services } from "../daemon/services";
import { waitForReviewState } from "../reviews/reconciliationJobs";
import { retirePublishedDraft } from "../reviews/pendingReviews";
import { notifyDiscussion } from "../reviews/reviewThreads";
import { captureSinceReview, recordSinceReview } from "../reviews/sinceReview";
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
  // Older clients omit the version. Read it now so Biff preserves edits from other tabs
  // while GitHub processes the request.
  let version = submission.version;
  if (version === undefined) {
    const initial = queryReviewByAlias(storage.db, alias);
    if (initial) version = queryPendingReview(storage.db, initial.id)?.version;
  }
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

  // Register the review with the request so the caller can detect a merge during publication.
  await reviews.findOrCreateReviewId();
  const retired = await storage.serialize("review", async () =>
    storage.db.transaction(() => {
      // Look up the alias again because Biff may have linked the PR while this save waited.
      const current = queryReviewByAlias(storage.db, alias);
      const changed =
        current &&
        retirePublishedDraft(storage.db, current.id, { ...submission, version }, review.id);

      // A review can have drafts before the inbox has a PR row to hold GitHub's receipt.
      const recorded = services.inbox.recordReview(alias, review, seenChanges);
      if (recorded && current && captured)
        recordSinceReview(
          storage.db,
          current.id,
          review.user.login,
          review.id,
          submission.commitId,
          captured.base,
          captured.units,
        );
      return changed;
    })(),
  );
  if (retired) notifyDiscussion(storage);
  // GitHub's review decision may have changed; read it rather than guess.
  void services.prSync.refresh(repo, number);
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
