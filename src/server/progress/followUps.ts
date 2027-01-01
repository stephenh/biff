import type { Database } from "bun:sqlite";
import type { FollowUp, ThreadFollowUp } from "../../shared/progress/followUps";
import {
  updatePrFollowUpGone,
  upsertLogicalHunk,
  queryFlaggedHunks,
  storeHunkApproval,
  updateFollowUp,
  updateMissingPresence,
} from "../stores/logicalHunkStore";
import { queryOlderThanReconciledHead, queryReviewByAlias } from "../stores/reviewStore";
import type { Storage } from "../database/storage";
import { matchesHunk, type HunkIdentity } from "../../shared/diffs/hunkIdentity";
import type { ReviewId } from "../../shared/reviews/reviews";
import {
  isCurrentHunkGeneration,
  invalidateHunkGenerations,
  type HunkGeneration,
} from "./hunkGenerations";
import {
  insertGitHubThread,
  queryGitHubThread,
  queryFlaggedThreads,
  queryThreadId,
  updateThreadFollowUp,
} from "../stores/reviewThreadStore";
import { queryInlineMessageChangedAt } from "../stores/reviewMessageStore";
import { insertPlaceholderAnchor, queryHasAnchor } from "../stores/threadAnchorStore";

/**
 * Flags visible from one source: a local review sees `local_head` presence, and a PR sees `pr_head`.
 *
 * Sidebar lists and inbox counts both read this, so they agree on which flags a source shows.
 */
export function followUps(
  storage: Storage,
  reviewId: ReviewId,
  source: "local" | "pr",
): FollowUp[] {
  const db = storage.db;
  const hunks: FollowUp[] = queryFlaggedHunks(db, reviewId, source).map((hunk) => ({
    ...hunk.identity,
    type: "hunk",
    source,
    head: hunk.head,
  }));
  const threads = queryFlaggedThreads(db, reviewId);
  return [
    ...hunks,
    ...threads.map((row): ThreadFollowUp => {
      const githubId =
        row.github_id ??
        (row.thread_key?.startsWith("inline:") ? Number(row.thread_key.slice(7)) : undefined);
      // The PR page shows GitHub threads and published review comments by their GitHub ID. Biff
      // threads keep their own ID even when published, because the local discussion shows them.
      return {
        type: "thread",
        id:
          row.kind !== "biff" && githubId !== undefined ? `github:${githubId}` : `local:${row.id}`,
        label: row.label?.slice(0, 120) || "Thread",
        location: { path: row.path, side: row.side, line: row.line },
        ...(githubId === undefined ? {} : { githubId }),
      };
    }),
  ];
}

/** How many follow-ups a PR shows, by its alias. A PR nobody has opened in Biff has none. */
export function prFollowUpCount(storage: Storage, alias: string): number {
  const review = queryReviewByAlias(storage.db, alias);
  return review ? followUps(storage, review.id, "pr").length : 0;
}

/** Flagging and approving a hunk is one durable operation. */
export function followUpHunk(
  storage: Storage,
  reviewId: ReviewId,
  source: "local" | "pr",
  hunk: HunkIdentity,
  head: string,
  enabled: boolean,
): Promise<FollowUp[]> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      const id = upsertLogicalHunk(db, reviewId, hunk);
      updateFollowUp(db, id, enabled);
      // Comparisons own presence. The next PR comparison treats a hunk as new work unless the
      // last comparison recorded it at its head, so a flag never overwrites presence. When no
      // comparison has recorded the hunk yet, the flag records it at the reader's head, so the
      // flag shows in the list right away. When the reader's head is older than the last PR
      // comparison's head, the page is stale and that comparison found the hunk gone, so the
      // flag records nothing.
      if (enabled && !(source === "pr" && queryOlderThanReconciledHead(db, reviewId, head)))
        updateMissingPresence(db, id, source, head);
      if (enabled) storeHunkApproval(db, reviewId, hunk, head, new Date().toISOString());
      // A comparison fetched before this flag must not clear it, so bump the generations.
      // Leave the reconciled heads alone: they are the last classified comparison, and
      // clearing them makes the next one count every hunk as new changes.
      invalidateHunkGenerations(storage, reviewId);
      return followUps(storage, reviewId, source);
    })(),
  );
}

/** One flag follows the whole discussion, including locally published threads. */
export function followUpThread(
  storage: Storage,
  reviewId: ReviewId,
  source: "local" | "pr",
  thread: ThreadFollowUp,
  enabled: boolean,
): Promise<FollowUp[]> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      flagThread(storage.db, reviewId, thread, enabled);
      return followUps(storage, reviewId, source);
    })(),
  );
}

/**
 * Drop PR hunk flags whose hunk is missing from the PR's latest complete diff.
 *
 * `PullRequestSync` runs this when GitHub reports a new head before a classified comparison
 * records it, such as while the review job owns classification. It deliberately writes
 * no comparison: it leaves `pr_reconciled_head`, `pr_reconciled_base` and unflagged
 * hunks' `pr_head` alone. `recordLatestHunks` compares the next classified diff against
 * them to decide whether a push brought new reviewable code.
 *
 * A flagged hunk missing from the diff stops showing as a PR follow-up (its `pr_head`
 * becomes NULL). Its flag clears only when the hunk is also gone from the local review,
 * as in `recordLatestHunks`. Returns false when a newer write superseded `token`.
 *
 * Until the classified comparison lands, `needsFollowUpDiff` stays true, so each
 * sync reads the diff again. That lasts only while thread sync skips classification.
 */
export function clearAbsentPrFollowUps(
  storage: Storage,
  reviewId: ReviewId,
  hunks: HunkIdentity[],
  token: HunkGeneration,
): Promise<boolean> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      if (!isCurrentHunkGeneration(storage, reviewId, "pr", token)) return false;
      for (const flagged of queryFlaggedHunks(db, reviewId, "pr")) {
        if (hunks.some((hunk) => matchesHunk(flagged.identity, hunk))) continue;
        updatePrFollowUpGone(db, flagged.id);
      }
      return true;
    })(),
  );
}

/**
 * Clear a PR's absent threads only after a complete remote fetch; resolution alone keeps flags.
 *
 * `startedAt` is when that fetch began. A thread whose root Biff published or changed at or after
 * then may be missing only because GitHub accepted it after the fetch read that page, so it keeps its flag.
 */
export async function reconcileFollowUpThreads(
  storage: Storage,
  reviewId: ReviewId,
  existingIds: number[],
  startedAt: number,
): Promise<void> {
  const ids = new Set(existingIds.map((id) => `github:${id}`));
  await storage.serialize("review", async () =>
    storage.db.transaction(() => {
      for (const flag of followUps(storage, reviewId, "pr"))
        if (
          flag.type === "thread" &&
          flag.id.startsWith("github:") &&
          !ids.has(flag.id) &&
          (queryInlineMessageChangedAt(storage.db, reviewId, Number(flag.id.slice(7))) ?? -1) <
            startedAt
        ) {
          flagThread(storage.db, reviewId, flag, false);
        }
    })(),
  );
}

/**
 * Flag or unflag a thread, creating a placeholder for a GitHub thread Biff hasn't imported yet.
 *
 * The placeholder is a thread row with the flag's location as its anchor and no messages. The
 * next conversation import finds it by its thread key and fills in the real messages.
 */
function flagThread(db: Database, review: ReviewId, flag: ThreadFollowUp, enabled: boolean): void {
  const local = flag.id.startsWith("local:");
  const remoteId = local ? null : Number(flag.id.slice(7));
  let thread = local
    ? queryThreadId(db, review, flag.id.slice(6))
    : queryGitHubThread(db, review, remoteId!);
  if (!thread && !enabled) return;
  if (!thread && local) throw new Error("Thread not found");
  thread ??= insertGitHubThread(db, review, "inline", `inline:${remoteId}`);
  if (!queryHasAnchor(db, thread)) insertPlaceholderAnchor(db, thread, flag.location, flag.label);
  updateThreadFollowUp(db, thread, enabled);
}
