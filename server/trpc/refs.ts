import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import type { Storage } from "../storage";
import type { ApiContext } from "./init";

/** A GitHub PR, named as `owner/name` plus its number. */
export const PullRequestRef = type({
  repo: /^[\w.-]+\/[\w.-]+$/,
  number: "number.integer > 0",
});
export type PullRequestRef = typeof PullRequestRef.infer;

/**
 * A local review lifetime in one registered working copy.
 *
 * `review` is either a durable review ID (64 hex characters) or a jj change ID (32 letters k–z),
 * matching the two forms `/api/workspaces/:id/changes/:review` has always accepted.
 */
export const WorkspaceReviewRef = type({
  workspace: "string > 0",
  review: /^(?:[k-z]{32}|[a-f0-9]{64})$/,
});
export type WorkspaceReviewRef = typeof WorkspaceReviewRef.infer;

/** Either kind of review; procedures that work for both take this. */
export const ReviewRef = PullRequestRef.or(WorkspaceReviewRef);
export type ReviewRef = typeof ReviewRef.infer;

/**
 * A PR, or a local review by its durable review ID.
 *
 * Unlike `ReviewRef`, a jj change ID is not accepted: discussions and reconciliation belong to a review lifetime.
 */
export const DurableReviewRef = PullRequestRef.or({ workspace: "string > 0", review: /^[a-f0-9]{64}$/ });
export type DurableReviewRef = typeof DurableReviewRef.infer;

/** The SQLite scope string that review storage keys on, such as `owner/name/12` or `jj/workspace/review`. */
export async function reviewScope(ctx: ApiContext, ref: ReviewRef): Promise<string> {
  if ("repo" in ref) return `${ref.repo.toLowerCase()}/${ref.number}`;
  // Local routes only serve registered working copies, never an arbitrary path the browser names.
  if (!(await ctx.services.workspaces.list()).some((workspace) => workspace.id === ref.workspace)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Working copy not found" });
  }
  return `jj/${ref.workspace}/${ref.review}`;
}

/** Review storage is optional in tests and tools; procedures that need it fail clearly without it. */
export function requireStorage(ctx: ApiContext): Storage {
  if (!ctx.services.storage) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Review storage is unavailable" });
  return ctx.services.storage;
}
