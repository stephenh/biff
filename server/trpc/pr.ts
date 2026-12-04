import type { FailedCheck, MentionUser, StackPosition } from "../../shared/types";
import { procedure, router } from "./init";
import { PullRequestRef } from "./refs";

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
});
