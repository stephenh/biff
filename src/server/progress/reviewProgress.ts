import type { HunkIdentity } from "../../shared/diffs/hunkIdentity";
import type { FollowUp, FollowUpTarget, ThreadFollowUp } from "../../shared/progress/followUps";
import type { ReviewedHunk } from "../../shared/progress/hunkProgress";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import type { ReviewId, ReviewRef } from "../../shared/reviews/reviews";
import type { Services } from "../daemon/services";
import { readDiscussion } from "../discussions/discussionThreads";
import { refreshConversation } from "../pullRequests/conversationImport";
import { reviewReconciliation, waitForReviewComparison } from "../reviews/reconciliationJobs";
import { queryPrFileReviewed } from "../stores/logicalHunkStore";
import { followUpHunk, followUps, followUpThread } from "./followUps";
import { updateHunkApprovals } from "./logicalHunks";

type FollowUpServices = Pick<Services, "storage" | "github" | "threadSync">;

/**
 * Save one file's approvals and update GitHub's Viewed checkbox for PRs.
 *
 * If GitHub rejects the update, Activity shows the failure and the approvals stay saved.
 * Retry reapplies the batch and checks whether to update Viewed again.
 */
export async function saveApprovals(
  services: Pick<Services, "storage" | "github">,
  reviewId: ReviewId,
  input: {
    review: ReviewRef;
    changes: { identity: HunkIdentity; reviewed: boolean }[];
    head: string;
  },
): Promise<ReviewedHunk[]> {
  const { review, changes, head } = input;
  const approvals = await updateHunkApprovals(services.storage, reviewId, changes, head);
  await pushFileViewed(services, review, reviewId, changes, head);
  return approvals;
}

/**
 * Return the updated flags. Readers can clear a saved flag even after the thread disappears.
 * All other thread requests return undefined if the discussion or PR lacks the thread.
 */
export async function setFollowUp(
  services: FollowUpServices,
  reviewId: ReviewId,
  alias: string,
  input: { review: ReviewRef; target: FollowUpTarget; enabled: boolean },
): Promise<FollowUp[] | undefined> {
  const { storage } = services;
  const { review, target, enabled } = input;
  const source = reviewSource(review);
  if (target.type === "hunk") {
    const flagged = await followUpHunk(
      storage,
      reviewId,
      source,
      target.identity,
      target.head,
      enabled,
    );
    // Flagging approves the hunk, which can complete its file.
    if (enabled)
      await pushFileViewed(
        services,
        review,
        reviewId,
        [{ identity: target.identity, reviewed: true }],
        target.head,
      );
    return flagged;
  }

  if (!enabled) {
    const existing = followUps(storage, reviewId, source).find(
      (item) => item.type === "thread" && item.id === target.id,
    );
    if (existing?.type === "thread")
      return followUpThread(storage, reviewId, source, existing, false);
  }
  const thread = await threadFollowUp(services, review, alias, target.id);
  if (!thread) return undefined;
  return followUpThread(storage, reviewId, source, thread, enabled);
}

/** Which side's presence a review's follow-ups use: a local review's working copy, or the PR's head. */
export function reviewSource(ref: ReviewRef): "local" | "pr" {
  return "repo" in ref ? "pr" : "local";
}

/**
 * Describe a thread for its follow-up from server-side state, never from the browser.
 *
 * Clients cannot invent thread identities: Biff threads must exist in the discussion,
 * and GitHub threads must exist in the PR's conversation.
 */
async function threadFollowUp(
  services: FollowUpServices,
  ref: ReviewRef,
  alias: string,
  id: string,
): Promise<ThreadFollowUp | undefined> {
  const storage = services.storage;
  if (id.startsWith("local:")) {
    const discussion = await readDiscussion(storage, alias);
    const thread = discussion.threads.find((entry) => `local:${entry.id}` === id);
    if (!thread) return undefined;
    return {
      type: "thread",
      id,
      location: thread.anchor,
      label: thread.messages[0]?.body.slice(0, 120) || "Local thread",
    };
  }
  if (!("repo" in ref)) throw new Error("Open this thread in its PR");
  const conversation = await refreshConversation(
    storage,
    services.github,
    services.threadSync,
    ref.repo,
    ref.number,
  );
  const thread = conversation.inline.find(
    (entry) => !entry.in_reply_to_id && `github:${entry.id}` === id,
  );
  if (!thread?.path) return undefined;
  return {
    type: "thread",
    id,
    label: thread.body.slice(0, 120),
    location: {
      path: thread.path,
      line: thread.line ?? thread.original_line ?? 1,
      side: thread.side ?? "RIGHT",
    },
  };
}

/**
 * Set GitHub's Viewed checkbox for a PR file whose saved approvals just changed.
 *
 * Each attempt, including Retry, skips stale heads and recomputes Viewed from the current approvals.
 * Mark a complete file only if the batch includes an approval. Unmark an incomplete file only if
 * the batch asks to unreview a hunk. I.e. approving one of three unapproved hunks pushes nothing,
 * and approving the last one marks the file. Local reviews have no GitHub Viewed state.
 */
async function pushFileViewed(
  services: Pick<Services, "storage" | "github">,
  ref: ReviewRef,
  reviewId: ReviewId,
  changes: { identity: { path: string }; reviewed: boolean }[],
  head: string,
): Promise<void> {
  if (!("repo" in ref) || !changes.length) return;
  const path = changes[0].identity.path;
  const storage = services.storage;

  // Only the recorded comparison says which hunks count, so wait for the PR's job to record it.
  // Skip when that job failed or recorded another head: the failure shows its own Retry in Activity,
  // and a tab showing an older push has nothing to say about GitHub's diff. After a restart there
  // is no job, and the viewer asks the reader to reopen the review.
  const alias = reviewAlias(ref);
  await waitForReviewComparison(storage, alias).catch(() => {});
  const job = reviewReconciliation(storage, alias);
  if (job?.state !== "ready" || job.head !== head) return;
  const reviewed = queryPrFileReviewed(storage.db, reviewId, path, head);
  if (!changes.some((change) => change.reviewed === reviewed)) return;
  await services.github.setFileViewed(ref.repo, ref.number, path, reviewed, head);
}
