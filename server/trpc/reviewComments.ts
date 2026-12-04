import { commentReads } from "../reviewStore";
import { waitForReviewState } from "../reviewReconciliation";
import { procedure } from "./init";
import { ensureReviewId, findReviewId, reviewAlias, ReviewRef } from "./refs";
import { ReadKeys } from "./schemas";

/** Procedures that read and acknowledge comments; they work for PRs and local reviews alike. */
export const reviewCommentProcedures = {
  /** Message read receipts. Local reads wait for shared reconciliation, as their route always did. */
  commentReads: procedure.input(ReviewRef).query(async (options): Promise<string[]> => {
    const storage = options.ctx.services.storage;
    if (!("repo" in options.input)) await waitForReviewState(storage, await reviewAlias(options.ctx, options.input));
    const reviewId = await findReviewId(options.ctx, options.input);
    return reviewId ? commentReads(storage, reviewId) : [];
  }),

  /** Mark displayed messages read; replies that arrive later stay unread. */
  saveCommentReads: procedure.input(ReviewRef.and({ keys: ReadKeys })).mutation(async (options): Promise<string[]> => {
    return commentReads(options.ctx.services.storage, await ensureReviewId(options.ctx, options.input), options.input.keys);
  }),
};
