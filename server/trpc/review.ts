import type { HunkHistory, SeenHunks } from "../../shared/hunkHistory";
import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import type { FollowUp } from "../../shared/followUps";
import { activeTimeSummary, parseActiveTimeSegments, recordActiveTime } from "../activeTime";
import { readDiscussion } from "../discussionThreads";
import { followUpHunk, followUps, followUpThread } from "../followUps";
import { hunkApprovals, updateHunkApprovals } from "../logicalHunks";
import type { GitHub } from "../github";
import { backfillHunkHistory, readHunkHistory, readSeenHunks, seeHunk } from "../hunkHistory";
import { waitForReviewComparison, waitForReviewState } from "../reviewReconciliation";
import { reviewIdentity } from "../reviewStore";
import { readSinceReview } from "../sinceReview";
import type { Storage } from "../storage";
import { commentReadProcedures } from "./comments";
import { discussionProcedures } from "./discussion";
import { reviewFileProcedures } from "./files";
import { procedure, router } from "./init";
import { PullRequestRef, requireStorage, reviewScope, ReviewRef, WorkspaceReviewRef } from "./refs";
import { ActiveTimeSegment, HunkComparison, HunkIdentity, UnitIdentity } from "./schemas";
import type { ApiContext } from "./init";
import type { ActiveTimeSummary } from "../../shared/activeTime";
import type { ReviewIdentity, ReviewedChange } from "../../shared/progress";

/** One file's approval changes; a whole-file action sends each of its units. */
const ApprovalChange = type({ identity: UnitIdentity, reviewed: "boolean" });

/** A follow-up flag on one hunk at a head, or on one local or GitHub thread. */
const FollowUpTarget = type({ type: "'hunk'", identity: HunkIdentity, head: /^[a-f0-9]{40,64}$/ })
  .or({ type: "'thread'", id: /^(?:local:[a-f0-9-]{36}|github:\d+)$/ });
export type FollowUpTarget = typeof FollowUpTarget.infer;

/** Procedures that work for both GitHub PRs and local working-copy reviews. */
export const reviewRouter = router({
  ...commentReadProcedures,
  ...discussionProcedures,
  ...reviewFileProcedures,

  /** The durable review lifetime, created on first read, with its linked PR or local bookmark. */
  // Identity creates the lifetime, so local reads accept only durable review IDs, not jj change IDs.
  identity: procedure.input(PullRequestRef.or(WorkspaceReviewRef.merge({ review: /^[a-f0-9]{64}$/ }))).query(async (options): Promise<ReviewIdentity> => {
    return reviewIdentity(requireStorage(options.ctx), await reviewScope(options.ctx, options.input));
  }),

  /** Personal reading time for this lifetime. Totals never wait for hunk reconciliation. */
  activeTime: procedure.input(ReviewRef).query(async (options): Promise<ActiveTimeSummary> => activeTimeSummary(requireStorage(options.ctx), await reviewScope(options.ctx, options.input))),

  /** Save reading segments idempotently by segment ID; the browser sends these with `keepalive` as the page hides. */
  recordActiveTime: procedure.input(ReviewRef.and({ segments: ActiveTimeSegment.array().atMostLength(100) })).mutation(async (options): Promise<ActiveTimeSummary> => {
    return recordActiveTime(requireStorage(options.ctx), await reviewScope(options.ctx, options.input), parseActiveTimeSegments(options.input.segments));
  }),

  /** Approved hunks and metadata units, after shared reconciliation has settled. */
  approvals: procedure.input(ReviewRef).query(async (options): Promise<ReviewedChange[]> => {
    const storage = requireStorage(options.ctx);
    const scope = await reviewScope(options.ctx, options.input);
    await waitForReviewState(storage, scope);
    return hunkApprovals(storage, scope);
  }),

  /**
   * Approve or unreview units in one file atomically, then return every approval.
   *
   * A PR's saved approvals are what GitHub's Viewed flags follow, so its background sync wakes up.
   */
  saveApprovals: procedure.input(ReviewRef.and({ head: "0 < string <= 200", changes: ApprovalChange.array().atMostLength(10000) })).mutation(async (options): Promise<ReviewedChange[]> => {
    const changes = options.input.changes;
    if (changes.some((change) => change.identity.path !== changes[0].identity.path)) throw new TRPCError({ code: "BAD_REQUEST", message: "Progress batch must belong to one file" });
    const approvals = await updateHunkApprovals(requireStorage(options.ctx), await reviewScope(options.ctx, options.input), changes, options.input.head);
    if ("repo" in options.input) options.ctx.services.githubViewedSync?.wake();
    return approvals;
  }),

  /** Personal follow-up flags on hunks and threads, after shared reconciliation has settled. */
  followUps: procedure.input(ReviewRef).query(async (options): Promise<FollowUp[]> => {
    const storage = requireStorage(options.ctx);
    const scope = await reviewScope(options.ctx, options.input);
    await waitForReviewState(storage, scope);
    return followUps(storage, scope);
  }),

  /** Flag or clear one follow-up. Flagging a hunk also approves it, in one durable operation. */
  setFollowUp: procedure.input(ReviewRef.and({ enabled: "boolean", target: FollowUpTarget })).mutation(async (options): Promise<FollowUp[]> => {
    const storage = requireStorage(options.ctx);
    const scope = await reviewScope(options.ctx, options.input);
    const target = options.input.target;
    if (target.type === "hunk") return followUpHunk(storage, scope, target.identity, target.head, options.input.enabled);
    const existing = followUps(storage, scope).find((item) => item.type === "thread" && item.id === target.id);
    if (!options.input.enabled && existing?.type === "thread") return followUpThread(storage, scope, existing, false);
    return followUpThread(storage, scope, await threadFollowUp(options.ctx, options.input, scope, target.id), options.input.enabled);
  }),

  /** Hunks the reader has encountered in this comparison, after shared reconciliation has settled. */
  seenHunks: procedure.input(ReviewRef.and(HunkComparison)).query(async (options): Promise<SeenHunks> => {
    const storage = requireStorage(options.ctx);
    const scope = await reviewScope(options.ctx, options.input);
    await waitForReviewState(storage, scope);
    return readSeenHunks(storage.db, scope, { head: options.input.head, base: options.input.base });
  }),

  /** Record that the reader encountered a hunk, once its comparison is classified. */
  seeHunk: procedure.input(ReviewRef.and(HunkComparison).and({ identity: UnitIdentity })).mutation(async (options): Promise<{ seenAt: string }> => {
    const storage = requireStorage(options.ctx);
    const scope = await reviewScope(options.ctx, options.input);
    await waitForReviewComparison(storage, scope);
    return seeHunk(storage, scope, options.input.identity, { head: options.input.head, base: options.input.base });
  }),

  /**
   * Earlier versions of one file's hunks, optionally relative to the displayed comparison.
   *
   * Retained local bodies stay readable offline. For a PR, missing legacy text is recovered once from
   * the last submitted review's patch; a failed recovery is reported without hiding retained versions.
   */
  historicalHunks: procedure.input(ReviewRef.and({ path: "0 < string <= 65000", "comparison?": HunkComparison })).query(async (options): Promise<HunkHistory> => {
    const storage = requireStorage(options.ctx);
    const scope = await reviewScope(options.ctx, options.input);
    await waitForReviewState(storage, scope);
    const pr = "repo" in options.input ? { repo: options.input.repo, number: String(options.input.number) } : undefined;
    return readHistoricalHunks(storage, scope, options.input.path, options.input.comparison, pr && { ...pr, github: options.ctx.services.github });
  }),
});

/** Read retained versions, backfilling legacy PR text from GitHub only when some is missing. */
async function readHistoricalHunks(storage: Storage, scope: string, path: string, comparison: typeof HunkComparison.infer | undefined,
  pr: { repo: string; number: string; github: GitHub } | undefined): Promise<HunkHistory> {
  let retained = readHunkHistory(storage.db, scope, path, comparison);
  if (!retained.missing || !pr) return retained;
  try {
    const viewer = await pr.github.viewerLogin();
    const history = readSinceReview(storage.db, scope, viewer);
    if (history.review) {
      const patch = await pr.github.patch(pr.repo, history.review.base, history.review.head);
      await backfillHunkHistory(storage.db, scope, patch, history.review.head, history.review.base, history.review.submittedAt);
      retained = readHunkHistory(storage.db, scope, path, comparison);
    }
  } catch (cause) {
    // Unavailable legacy evidence must not hide versions already retained locally.
    retained.backfillError = cause instanceof Error ? cause.message : "Could not recover older hunk text";
  }
  return retained;
}


/**
 * Describe a thread for its follow-up from server-side state, never from the browser.
 *
 * Clients cannot invent thread identities: local threads must exist in the discussion,
 * and GitHub threads must exist in the PR's conversation.
 */
async function threadFollowUp(ctx: ApiContext, ref: ReviewRef, scope: string, id: string): Promise<Extract<FollowUp, { type: "thread" }>> {
  const storage = requireStorage(ctx);
  if (id.startsWith("local:")) {
    const discussion = await readDiscussion(storage, scope);
    const thread = discussion.threads.find((entry) => `local:${entry.id}` === id);
    if (!thread) throw new TRPCError({ code: "NOT_FOUND", message: "Thread not found" });
    return { type: "thread", id, location: thread.anchor, label: thread.messages[0]?.body.slice(0, 120) || "Local thread" };
  }
  if (!("repo" in ref)) throw new TRPCError({ code: "BAD_REQUEST", message: "Open this thread in its PR" });
  const conversation = await ctx.services.github.conversation(ref.repo, String(ref.number));
  const thread = conversation.inline.find((entry) => !entry.in_reply_to_id && `github:${entry.id}` === id);
  if (!thread?.path) throw new TRPCError({ code: "NOT_FOUND", message: "Thread not found" });
  return { type: "thread", id, label: thread.body.slice(0, 120), location: { path: thread.path, line: thread.line ?? thread.original_line ?? 1, side: thread.side ?? "RIGHT" } };
}
