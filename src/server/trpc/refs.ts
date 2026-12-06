import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import { queryReviewByAlias } from "../reviews/reviewStore";
import { findOrCreateReview } from "../reviews/reviews";
import type { ReviewId } from "../../shared/types";
import { reviewAlias } from "../../shared/reviewAlias";
import type { ApiContext, ProcedureContext } from "./init";

/** A GitHub PR, named as `owner/name` plus its number. */
export const PullRequestRef = type({
  repo: /^[\w.-]+\/[\w.-]+$/,
  number: "number.integer > 0",
});
export type PullRequestRef = typeof PullRequestRef.infer;

/**
 * A local review in one registered working copy.
 *
 * `id` is either a durable review ID (64 hex characters) or a jj change ID (32 letters k–z),
 * matching the two forms `/api/workspaces/:id/changes/:review` has always accepted.
 */
export const WorkingCopyReviewRef = type({
  workingCopy: "string > 0",
  id: /^(?:[k-z]{32}|[a-f0-9]{64})$/,
});
export type WorkingCopyReviewRef = typeof WorkingCopyReviewRef.infer;

/** Either kind of review; procedures that work for both take this. */
export const ReviewRef = PullRequestRef.or(WorkingCopyReviewRef);
export type ReviewRef = typeof ReviewRef.infer;

/**
 * A PR, or a local review by its durable review ID.
 *
 * Unlike `ReviewRef`, a jj change ID is not accepted: discussions and reconciliation belong to a logical review, not a change.
 */
export const DurableReviewRef = PullRequestRef.or({
  workingCopy: "string > 0",
  id: /^[a-f0-9]{64}$/,
});
export type DurableReviewRef = typeof DurableReviewRef.infer;

/**
 * The alias a request names a review by: `owner/name/12` for a PR, or `jj/<workingCopy>/<review>` for a local review.
 *
 * Aliases map to a `reviews.id` through `review_aliases`. Reconciliation jobs and discussion edits stay keyed by
 * alias, because a merge can move it to another review while they wait on GitHub.
 */
export async function requestAlias(ctx: ApiContext, ref: ReviewRef): Promise<string> {
  // Local routes only serve registered working copies, never an arbitrary path the browser names.
  if (
    !("repo" in ref) &&
    !(await ctx.services.workingCopies.list()).some(
      (workingCopy) => workingCopy.id === ref.workingCopy,
    )
  ) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Working copy not found" });
  }
  return reviewAlias(ref);
}

/** The review a request names, created on first use. Writes use this. */
export async function findOrCreateReviewId(
  ctx: ProcedureContext,
  ref: ReviewRef,
): Promise<ReviewId> {
  return findOrCreateAliasReviewId(ctx, await requestAlias(ctx, ref));
}

/** The review a request names, if it has one. Reads use this, so looking never creates a review. */
export async function findReviewId(
  ctx: ProcedureContext,
  ref: ReviewRef,
): Promise<ReviewId | undefined> {
  return findAliasReviewId(ctx, await requestAlias(ctx, ref));
}

/** `findOrCreateReviewId` for an alias the procedure already holds, after `requestAlias`. */
export async function findOrCreateAliasReviewId(
  ctx: ProcedureContext,
  alias: string,
): Promise<ReviewId> {
  const review = await findOrCreateReview(ctx.services.storage, alias);
  ctx.resolvedReviews.add(review.id);
  return review.id;
}

/** `findReviewId` for an alias the procedure already holds. */
export async function findAliasReviewId(
  ctx: ProcedureContext,
  alias: string,
): Promise<ReviewId | undefined> {
  // Serialize behind admitted writes, so a review created by an earlier request is visible.
  const review = await ctx.services.storage.serialize("review", async () =>
    queryReviewByAlias(ctx.services.storage.db, alias),
  );
  if (review) ctx.resolvedReviews.add(review.id);
  return review?.id;
}
