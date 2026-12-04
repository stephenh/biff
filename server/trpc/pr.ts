import { registerReviewChanges } from "../reviewChanges";
import { waitForReviewState } from "../reviewReconciliation";
import { readSinceReview } from "../sinceReview";
import { procedure, router } from "./init";
import { PullRequestRef, requireStorage, reviewScope } from "./refs";
import type { FailedCheck, MentionUser, StackPosition } from "../../shared/types";
import type { SinceReview } from "../../shared/sinceReview";

/** Procedures scoped to one GitHub PR. */
export const prRouter = router({
  /** Where this PR sits in its stack of open PRs, or null when it is not stacked. */
  stack: procedure.input(PullRequestRef).query((options): Promise<StackPosition | null> => options.ctx.services.github.stack(options.input.repo, String(options.input.number))),

  /** Failed CI checks with links, read when the reader opens the CI popover. */
  failedChecks: procedure.input(PullRequestRef).query((options): Promise<FailedCheck[]> => options.ctx.services.github.failedChecks(options.input.repo, String(options.input.number))),

  /** Repository users matching an @mention being typed in a comment. */
  mentions: procedure.input(PullRequestRef.merge({ query: "string <= 100" })).query((options): Promise<MentionUser[]> => {
    return options.ctx.services.github.mentionUsers(options.input.repo, String(options.input.number), options.input.query);
  }),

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
