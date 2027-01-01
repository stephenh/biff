import { type } from "arktype";
import { newCommits, openDiff, sinceReview } from "./prDiff";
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

  openDiff: procedure
    .input(type({ pr: PullRequestRef, "commit?": "string <= 200" }))
    .query((options): Promise<PullRequestDiff> =>
      openDiff(options.ctx.services, options.input.pr, options.input.commit),
    ),

  newCommits: procedure
    .input(type({ pr: PullRequestRef, head: CommitSha }))
    .query((options): Promise<number | null> =>
      newCommits(options.ctx.services, options.input.pr, options.input.head),
    ),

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
    .query((options): Promise<SinceReview> =>
      sinceReview(options.ctx.services, options.input.pr, (alias) =>
        findAliasReviewId(options.ctx, alias),
      ),
    ),
});
