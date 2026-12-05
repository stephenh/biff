import { prStack } from "./prStack";
import { type } from "arktype";
import { registerReviewChanges } from "../inbox/reviewChanges";
import { parsePatchFiles } from "@pierre/diffs";
import {
  startReviewReconciliation,
  waitForReviewState,
  type ReconciliationReporter,
} from "../reviews/reviewReconciliation";
import { beginHunkReconciliation } from "../progress/logicalHunks";
import { recordPrHunks } from "../progress/recordPrHunks";
import { queryReviewByAlias } from "../reviews/reviewStore";
import { recordPullRequest } from "../reviews/reviews";
import type { Services } from "../daemon/services";
import { readSinceReview } from "../progress/sinceReview";
import { prCommentRouter } from "../discussions/prCommentRouter";
import { prDraftRouter } from "../discussions/prDraftRouter";
import { prFileRouter } from "./prFileRouter";
import { procedure, router } from "../trpc/init";
import { findAliasReviewId, PullRequestRef } from "../trpc/refs";
import type {
  CachedRead,
  Conversation,
  FailedCheck,
  PullRequestDiff,
  MentionUser,
  PullRequest,
  PullRequestStatus,
  StackPosition,
} from "../../shared/types";
import type { SinceReview } from "../../shared/progress/sinceReview";
import { prAlias, reviewAlias } from "../../shared/reviewAlias";

/**
 * A PR whose saved projection the browser polls.
 *
 * `refresh` asks the shared background refresh to run now. It never waits for GitHub: the
 * answer is the saved snapshot with `sync.refreshing`, and later polls see the result.
 */
const CachedPullRequestRead = type({ pr: PullRequestRef, "refresh?": "boolean" });

/** Procedures scoped to one GitHub PR. */
export const prRouter = router({
  ...prCommentRouter,
  ...prDraftRouter,
  ...prFileRouter,

  /**
   * The PR and its patch, for all changes or one `commit`, and the start of shared reconciliation.
   *
   * Loading also records the PR's commits and head, which links a local review whose bookmark tip is that head.
   * For all changes, thread sync and hunk classification run in the background reconciliation,
   * and the answer says so with `reconciliation: true`.
   */
  review: procedure
    .input(type({ pr: PullRequestRef, "commit?": "string <= 200" }))
    .query(async (options): Promise<PullRequestDiff> => {
      const services = options.ctx.services;
      const repo = options.input.pr.repo;
      const number = String(options.input.pr.number);
      const alias = prAlias(repo, number);
      const review = await services.github.pullRequestDiff(
        repo,
        number,
        options.input.commit || "all",
      );
      await recordPullRequest(
        services.storage,
        alias,
        review.commits.map((commit) => commit.sha),
        review.pr.state === "closed",
        review.pr.head.sha,
      );
      if (review.commit !== "all") return review;

      const files = parsePatchFiles(review.patch, undefined, true).flatMap((entry) =>
        entry.files.map((file) => file.name),
      );
      startReviewReconciliation(
        services.storage,
        alias,
        { head: review.pr.head.sha, base: review.pr.base.sha },
        files,
        async (reporter) => {
          await services.threadSync.refresh(repo, number, review);
          // Saved-state reads wait only for threads to move to this comparison, not for
          // classification, which can download sources for seconds.
          reporter.sharedReady();
          await recordComparison(services, alias, review, reporter);
        },
      );
      return { ...review, reconciliation: true };
    }),

  /** Where this PR sits in its stack of open PRs, or null when it is not stacked. */
  stack: procedure
    .input(type({ pr: PullRequestRef }))
    .query((options): Promise<StackPosition | null> =>
      prStack(
        options.ctx.services.storage.db,
        options.ctx.services.github,
        options.input.pr.repo,
        String(options.input.pr.number),
      ),
    ),

  /** Failed CI checks with links, read when the reader opens the CI popover. */
  failedChecks: procedure
    .input(type({ pr: PullRequestRef }))
    .query((options): Promise<FailedCheck[]> =>
      options.ctx.services.github.failedChecks(
        options.input.pr.repo,
        String(options.input.pr.number),
      ),
    ),

  /** Repository users matching an @mention being typed in a comment. */
  mentions: procedure
    .input(type({ pr: PullRequestRef, query: "string <= 100" }))
    .query((options): Promise<MentionUser[]> => {
      return options.ctx.services.repositoryUsers.mentions(
        options.input.pr.repo,
        String(options.input.pr.number),
        options.input.query,
      );
    }),

  /** Review decision, approvers, and CI summary from SQLite, refreshed from GitHub in the background. */
  status: procedure
    .input(CachedPullRequestRead)
    .query((options): Promise<CachedRead<PullRequestStatus>> =>
      options.ctx.services.prReads.read(
        options.input.pr.repo,
        String(options.input.pr.number),
        "status",
        options.input.refresh === true,
      ),
    ),

  /** Title, description, and branches from SQLite, refreshed from GitHub in the background. */
  metadata: procedure
    .input(CachedPullRequestRead)
    .query((options): Promise<CachedRead<PullRequest>> =>
      options.ctx.services.prReads.read(
        options.input.pr.repo,
        String(options.input.pr.number),
        "metadata",
        options.input.refresh === true,
      ),
    ),

  /** Comments, reviews, and threads from SQLite, refreshed from GitHub in the background. */
  conversation: procedure
    .input(CachedPullRequestRead)
    .query((options): Promise<CachedRead<Conversation>> =>
      options.ctx.services.prReads.read(
        options.input.pr.repo,
        String(options.input.pr.number),
        "conversation",
        options.input.refresh === true,
      ),
    ),

  /** Hunks added or kept since the reader's last submitted review, once shared reconciliation settles. */
  sinceReview: procedure
    .input(type({ pr: PullRequestRef }))
    .query(async (options): Promise<SinceReview> => {
      const storage = options.ctx.services.storage;
      const alias = reviewAlias(options.input.pr);
      await waitForReviewState(storage, alias);
      const viewer = await options.ctx.services.github.viewer();
      registerReviewChanges(storage.db, alias, viewer);
      const reviewId = await findAliasReviewId(options.ctx, alias);
      return reviewId
        ? readSinceReview(storage.db, reviewId, viewer)
        : { head: null, base: null, hunks: [] };
    }),
});

/**
 * Classify and record the PR's hunks for this comparison, retrying when a pass is rejected.
 *
 * A pass fails when GitHub truncated the diff or the PR moved, or when flagging a follow-up or
 * linking a local review started a newer generation. Three passes cover a user action; a diff
 * that stays incomplete or a PR that keeps changing asks the reader to refresh instead.
 */
async function recordComparison(
  services: Services,
  alias: string,
  review: PullRequestDiff,
  reporter: ReconciliationReporter,
): Promise<void> {
  const storage = services.storage;
  for (let attempt = 0; attempt < 3; attempt++) {
    // Look the review up on each pass: linking a local review since the last one moves the PR to another review.
    const reviewId = queryReviewByAlias(storage.db, alias)?.id;
    if (!reviewId) throw new Error("Open the PR in Biff before preparing its files");
    const token = beginHunkReconciliation(storage, reviewId, "pr");
    if (
      await recordPrHunks(
        storage,
        services.github,
        services.fileSources,
        alias,
        review,
        token,
        reporter,
      )
    )
      return;
  }
  throw new Error("GitHub's diff was incomplete or the PR changed; refresh the review");
}
