import { type } from "arktype";
import { parsePatchFiles } from "@pierre/diffs";
import {
  startReviewReconciliation,
  waitForReviewState,
  type ReconciliationReporter,
} from "../reviews/reconciliationJobs";
import { beginHunkGeneration } from "../progress/hunkGenerations";
import { recordPrHunks } from "../progress/recordPrHunks";
import { queryReviewByAlias } from "../stores/reviewStore";
import { recordPullRequest } from "../reviews/reviews";
import type { Services } from "../daemon/services";
import { readSinceReview } from "../progress/sinceReview";
import { prCommentRouter } from "../discussions/prCommentRouter";
import { pendingReviewRouter } from "../discussions/pendingReviewRouter";
import { prFileRouter } from "./prFileRouter";
import { procedure, router } from "../trpc/init";
import { CommitSha } from "../trpc/schemas";
import { findAliasReviewId, PullRequestRef } from "../trpc/refs";
import type {
  CachedRead,
  FailedCheck,
  PullRequestDiff,
  MentionUser,
  PullRequest,
  PullRequestStatus,
  StackPosition,
} from "../../shared/pullRequests/pullRequests";
import type { Conversation } from "../../shared/discussions/githubComments";
import type { SinceReview } from "../../shared/progress/sinceReview";
import { prAlias, reviewAlias } from "../../shared/reviews/reviewAliases";

/**
 * A PR whose saved data the browser polls.
 *
 * `refresh` asks the shared background refresh to run now. It never waits for GitHub: the
 * answer is the saved snapshot with `sync.refreshing`, and later polls see the result.
 */
const CachedPullRequestRead = type({ pr: PullRequestRef, "refresh?": "boolean" });

/** Procedures scoped to one GitHub PR. */
export const prRouter = router({
  ...prCommentRouter,
  ...pendingReviewRouter,
  ...prFileRouter,

  /**
   * The PR and its patch, for all changes or one `commit`, and the start of shared reconciliation.
   *
   * Opening also records the PR's commits and head, which links a local review whose bookmark tip is that head.
   * For all changes, thread sync and hunk classification run in the background reconciliation,
   * and the answer says so with `reconciliation: true`.
   */
  openDiff: procedure
    .input(type({ pr: PullRequestRef, "commit?": "string <= 200" }))
    .query(async (options): Promise<PullRequestDiff> => {
      const services = options.ctx.services;
      const repo = options.input.pr.repo;
      const number = options.input.pr.number;
      const alias = prAlias(repo, number);
      const diff = await services.github.pullRequestDiff(
        repo,
        number,
        options.input.commit || "all",
      );
      await recordPullRequest(
        services.storage,
        alias,
        diff.commits.map((commit) => commit.sha),
        diff.pr.state === "closed",
        diff.pr.head.sha,
      );
      if (diff.commit !== "all") return diff;

      const files = parsePatchFiles(diff.patch, undefined, true).flatMap((entry) =>
        entry.files.map((file) => file.name),
      );
      startReviewReconciliation(
        services.storage,
        alias,
        { head: diff.pr.head.sha, base: diff.pr.base.sha },
        files,
        async (reporter) => {
          await services.threadSync.refresh(repo, number, diff);
          // Saved-state reads wait only for threads to move to this comparison, not for
          // classification, which can download sources for seconds.
          reporter.sharedReady();
          await recordComparison(services, alias, diff, reporter);
        },
      );
      return { ...diff, reconciliation: true };
    }),

  /**
   * How many commits the PR has after `head`, the commit on screen, or null when the PR no longer
   * contains `head`.
   */
  newCommits: procedure
    .input(type({ pr: PullRequestRef, head: CommitSha }))
    .query(async (options): Promise<number | null> => {
      const { pr, head } = options.input;
      const commits = await options.ctx.services.github.commits(pr.repo, pr.number);
      // GitHub lists the oldest commit first. I.e. with `head` at index 0 of 3 commits, 2 are new.
      // A rebase or an amend gives old commits new IDs. Biff can't tell those from new work, so it
      // gives no count.
      const index = commits.findIndex((commit) => commit.sha === head);
      return index === -1 ? null : commits.length - 1 - index;
    }),

  /**
   * Where this PR sits in its stack, with each stacked PR's progress and unread threads, from SQLite.
   *
   * It's null when the PR isn't stacked. It has no `data` when the browser should keep showing its last
   * stack; see `PullRequestReads.stack`. `refresh`, which Retry sends, also reads the repository's open PRs from GitHub
   * in the background.
   */
  stack: procedure
    .input(CachedPullRequestRead)
    .query((options): CachedRead<StackPosition | null> =>
      options.ctx.services.prReads.stack(
        options.input.pr.repo,
        options.input.pr.number,
        options.input.refresh === true,
      ),
    ),

  /** Failed CI checks with links, read when the reader opens the CI popover. */
  failedChecks: procedure
    .input(type({ pr: PullRequestRef }))
    .query((options): Promise<FailedCheck[]> =>
      options.ctx.services.github.failedChecks(options.input.pr.repo, options.input.pr.number),
    ),

  /** Repository users matching an @mention being typed in a comment. */
  mentions: procedure
    .input(type({ pr: PullRequestRef, query: "string <= 100" }))
    .query((options): Promise<MentionUser[]> => {
      return options.ctx.services.repositoryUsers.mentions(
        options.input.pr.repo,
        options.input.pr.number,
        options.input.query,
      );
    }),

  /** Review decision, approvers, and CI summary from SQLite, refreshed from GitHub in the background. */
  status: procedure
    .input(CachedPullRequestRead)
    .query((options): Promise<CachedRead<PullRequestStatus>> =>
      options.ctx.services.prReads.read(
        options.input.pr.repo,
        options.input.pr.number,
        "status",
        options.input.refresh === true,
      ),
    ),

  /** Title, description, and branches from SQLite, refreshed from GitHub in the background. */
  overview: procedure
    .input(CachedPullRequestRead)
    .query((options): Promise<CachedRead<PullRequest>> =>
      options.ctx.services.prReads.read(
        options.input.pr.repo,
        options.input.pr.number,
        "overview",
        options.input.refresh === true,
      ),
    ),

  /** Comments, reviews, and threads from SQLite, refreshed from GitHub in the background. */
  conversation: procedure
    .input(CachedPullRequestRead)
    .query((options): Promise<CachedRead<Conversation>> =>
      options.ctx.services.prReads.read(
        options.input.pr.repo,
        options.input.pr.number,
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
      const viewer = options.ctx.services.viewer;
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
 * linking a local review started a newer generation. Three passes cover a reader's action; a diff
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
    const token = beginHunkGeneration(storage, reviewId, "pr");
    if (
      await recordPrHunks(
        storage,
        services.github,
        services.fileSources,
        alias,
        services.viewer,
        review,
        token,
        reporter,
      )
    )
      return;
  }
  throw new Error("GitHub's diff was incomplete or the PR changed; refresh the review");
}
