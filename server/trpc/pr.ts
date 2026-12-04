import { type } from "arktype";
import { registerReviewChanges } from "../reviewChanges";
import { parsePatchFiles } from "@pierre/diffs";
import { startReviewReconciliation, waitForReviewState } from "../reviewReconciliation";
import { recordPullRequest } from "../reviewStore";
import { readSinceReview } from "../sinceReview";
import { prCommentProcedures } from "./prComments";
import { prDraftProcedures } from "./prDrafts";
import { prFileProcedures } from "./prFiles";
import { procedure, router } from "./init";
import { findAliasReviewId, PullRequestRef } from "./refs";
import type {
  CachedRead,
  Conversation,
  FailedCheck,
  GitHubReview,
  MentionUser,
  PullRequest,
  PullRequestStatus,
  StackPosition,
} from "../../shared/types";
import type { SinceReview } from "../../shared/sinceReview";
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
  ...prCommentProcedures,
  ...prDraftProcedures,
  ...prFileProcedures,

  /**
   * The PR and its patch, for all changes or one `commit`, and the start of shared reconciliation.
   *
   * Loading also records the PR for review history and schedules discovery of local working copies.
   * With storage and Viewed sync, thread sync and Viewed preparation run in the background reconciliation,
   * and the answer says so with `reconciliation: true`.
   */
  review: procedure
    .input(type({ pr: PullRequestRef, "commit?": "string <= 200" }))
    .query(async (options): Promise<GitHubReview> => {
      const services = options.ctx.services;
      const repo = options.input.pr.repo;
      const number = String(options.input.pr.number);
      const alias = prAlias(repo, number);
      const review = await services.github.review(repo, number, options.input.commit || "all");
      await recordPullRequest(
        services.storage,
        alias,
        review.commits.map((commit) => commit.sha),
        review.pr.state === "closed",
        review.pr.head.sha,
      );
      if (review.pr.state !== "closed") services.localPrLinks?.schedule(alias, review.pr.head.sha);
      const viewedSync = services.githubViewedSync;
      if (review.commit === "all" && viewedSync) {
        const files = parsePatchFiles(review.patch, undefined, true).flatMap((entry) =>
          entry.files.map((file) => file.name),
        );
        startReviewReconciliation(
          services.storage,
          alias,
          { head: review.pr.head.sha, base: review.pr.base.sha },
          files,
          async (reporter) => {
            await services.github.threadSync.refresh(repo, number, review);
            await viewedSync.prepare(repo, number, review, reporter);
          },
        );
        return { ...review, reconciliation: true };
      }
      if (review.commit === "all") await services.github.threadSync.refresh(repo, number, review);
      return review;
    }),

  /** Where this PR sits in its stack of open PRs, or null when it is not stacked. */
  stack: procedure
    .input(type({ pr: PullRequestRef }))
    .query((options): Promise<StackPosition | null> =>
      options.ctx.services.github.stack(options.input.pr.repo, String(options.input.pr.number)),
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
      return options.ctx.services.github.mentionUsers(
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
      const viewer = await options.ctx.services.github.viewerLogin();
      registerReviewChanges(storage.db, alias, viewer);
      const reviewId = await findAliasReviewId(options.ctx, alias);
      return reviewId
        ? readSinceReview(storage.db, reviewId, viewer)
        : { head: null, base: null, hunks: [] };
    }),
});
