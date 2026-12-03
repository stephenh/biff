import type { ReviewIdentity } from "../../shared/progress";
import { reviewIdentity } from "../reviewStore";
import { procedure, router } from "./init";
import { PullRequestRef, requireStorage, reviewScope, WorkspaceReviewRef } from "./refs";

/** Procedures that work for both GitHub PRs and local working-copy reviews. */
export const reviewRouter = router({
  /** The durable review lifetime, created on first read, with its linked PR or local bookmark. */
  // Identity creates the lifetime, so local reads accept only durable review IDs, not jj change IDs.
  identity: procedure.input(PullRequestRef.or(WorkspaceReviewRef.merge({ review: /^[a-f0-9]{64}$/ }))).query(async (options): Promise<ReviewIdentity> => reviewIdentity(requireStorage(options.ctx), await reviewScope(options.ctx, options.input))),
});
