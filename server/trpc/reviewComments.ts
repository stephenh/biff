import { type } from "arktype";
import { commentReads } from "../reviewStore";
import { waitForReviewState } from "../reviewReconciliation";
import { procedure } from "./init";
import { findOrCreateReviewId, findAliasReviewId, requestAlias, ReviewRef } from "./refs";
import { ReadKeys } from "./schemas";

/** Procedures that read and acknowledge comments; they work for PRs and local reviews alike. */
export const reviewCommentProcedures = {
  /** Message read receipts. Local reads wait for shared reconciliation, as their route always did. */
  commentReads: procedure
    .input(type({ review: ReviewRef }))
    .query(async (options): Promise<string[]> => {
      const storage = options.ctx.services.storage;
      const alias = await requestAlias(options.ctx, options.input.review);
      if (!("repo" in options.input.review)) await waitForReviewState(storage, alias);
      const reviewId = await findAliasReviewId(options.ctx, alias);
      return reviewId ? commentReads(storage, reviewId) : [];
    }),

  /** Mark displayed messages read; replies that arrive later stay unread. */
  saveCommentReads: procedure
    .input(type({ review: ReviewRef, keys: ReadKeys }))
    .mutation(async (options): Promise<string[]> => {
      return commentReads(
        options.ctx.services.storage,
        await findOrCreateReviewId(options.ctx, options.input.review),
        options.input.keys,
      );
    }),
};
