import { type } from "arktype";
import type { StackPosition } from "../../shared/types";
import { procedure, router } from "./init";

/** A GitHub PR, named as `owner/name` plus its number. */
export const PullRequestRef = type({
  repo: /^[\w.-]+\/[\w.-]+$/,
  number: "number.integer > 0",
});

/** Procedures scoped to one GitHub PR. */
export const prRouter = router({
  /** Where this PR sits in its stack of open PRs, or null when it is not stacked. */
  stack: procedure.input(PullRequestRef).query((options): Promise<StackPosition | null> => options.ctx.services.github.stack(options.input.repo, String(options.input.number))),
});
