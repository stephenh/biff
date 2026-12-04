import { registerReviewChanges } from "../reviewChanges";
import { parsePatchFiles } from "@pierre/diffs";
import { startReviewReconciliation, waitForReviewState } from "../reviewReconciliation";
import { recordPullRequest } from "../reviewStore";
import { readSinceReview } from "../sinceReview";
import { prCommentProcedures } from "./comments";
import { prDraftProcedures } from "./drafts";
import { prFileProcedures } from "./files";
import { procedure, router } from "./init";
import { PullRequestRef, requireStorage, reviewScope } from "./refs";
import type { ApiContext } from "./init";
import type { PullRequestReads } from "../pullRequestReads";
import { TRPCError } from "@trpc/server";
import type { CachedRead, Conversation, FailedCheck, GitHubReview, MentionUser, PullRequest, PullRequestStatus, StackPosition } from "../../shared/types";
import type { SinceReview } from "../../shared/sinceReview";

/**
 * A PR whose saved projection the browser polls.
 *
 * `refresh` asks the shared background refresh to run now. It never waits for GitHub: the
 * answer is the saved snapshot with `sync.refreshing`, and later polls see the result.
 */
const CachedPullRequestRead = PullRequestRef.merge({ "refresh?": "boolean" });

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
  review: procedure.input(PullRequestRef.and({ "commit?": "string <= 200" })).query(async (options): Promise<GitHubReview> => {
    const services = options.ctx.services;
    const repo = options.input.repo;
    const number = String(options.input.number);
    const scope = `${repo.toLowerCase()}/${number}`;
    const review = await services.github.review(repo, number, options.input.commit || "all");
    if (services.storage) await recordPullRequest(services.storage, scope, review.commits.map((commit) => commit.sha), review.pr.state === "closed", review.pr.head.sha);
    if (review.pr.state !== "closed") services.localPrLinks?.schedule(scope, review.pr.head.sha);
    const viewedSync = services.githubViewedSync;
    if (review.commit === "all" && services.storage && viewedSync) {
      const files = parsePatchFiles(review.patch, undefined, true).flatMap((entry) => entry.files.map((file) => file.name));
      startReviewReconciliation(services.storage, scope, { head: review.pr.head.sha, base: review.pr.base.sha }, files, async (reporter) => {
        await services.github.syncThreads(repo, number, review);
        await viewedSync.prepare(repo, number, review, reporter);
      });
      return { ...review, reconciliation: true };
    }
    if (review.commit === "all") await services.github.syncThreads(repo, number, review);
    return review;
  }),

  /** Where this PR sits in its stack of open PRs, or null when it is not stacked. */
  stack: procedure.input(PullRequestRef).query((options): Promise<StackPosition | null> => options.ctx.services.github.stack(options.input.repo, String(options.input.number))),

  /** Failed CI checks with links, read when the reader opens the CI popover. */
  failedChecks: procedure.input(PullRequestRef).query((options): Promise<FailedCheck[]> => options.ctx.services.github.failedChecks(options.input.repo, String(options.input.number))),

  /** Repository users matching an @mention being typed in a comment. */
  mentions: procedure.input(PullRequestRef.merge({ query: "string <= 100" })).query((options): Promise<MentionUser[]> => {
    return options.ctx.services.github.mentionUsers(options.input.repo, String(options.input.number), options.input.query);
  }),

  /** Review decision, approvers, and CI summary from SQLite, refreshed from GitHub in the background. */
  status: procedure.input(CachedPullRequestRead).query((options): Promise<CachedRead<PullRequestStatus>> => prReads(options.ctx).read(options.input.repo, String(options.input.number), "status", options.input.refresh === true)),

  /** Title, description, and branches from SQLite, refreshed from GitHub in the background. */
  metadata: procedure.input(CachedPullRequestRead).query((options): Promise<CachedRead<PullRequest>> => prReads(options.ctx).read(options.input.repo, String(options.input.number), "metadata", options.input.refresh === true)),

  /** Comments, reviews, and threads from SQLite, refreshed from GitHub in the background. */
  conversation: procedure.input(CachedPullRequestRead).query((options): Promise<CachedRead<Conversation>> => prReads(options.ctx).read(options.input.repo, String(options.input.number), "conversation", options.input.refresh === true)),

  /** Hunks added or kept since the reader's last submitted review, once shared reconciliation settles. */
  sinceReview: procedure.input(PullRequestRef).query(async (options): Promise<SinceReview> => {
    const storage = requireStorage(options.ctx);
    const scope = await reviewScope(options.ctx, options.input);
    await waitForReviewState(storage, scope);
    const viewer = await options.ctx.services.github.viewerLogin();
    registerReviewChanges(storage.db, scope, viewer);
    return readSinceReview(storage.db, scope, viewer);
  }),
});

/** The one PullRequestReads per server, which coalesces refreshes and cooldowns across tabs. */
function prReads(ctx: ApiContext): PullRequestReads {
  if (!ctx.services.prReads) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Saved PR reads are unavailable" });
  return ctx.services.prReads;
}
