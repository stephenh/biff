import type { Database } from "bun:sqlite";
import type { FollowUp, ThreadFollowUp } from "../../shared/progress/followUps";
import {
  toHunkIdentity,
  findOrCreateLogicalHunk,
  reviewHunk,
  type LogicalHunkRow,
} from "./logicalHunks";
import type { Storage } from "../database/storage";
import { matchesHunk, type HunkIdentity } from "../../shared/diffs/hunkIdentity";
import type { ReviewId } from "../reviews/reviewStore";
import {
  currentReconciliation,
  invalidateReconciliations,
  type HunkReconciliation,
} from "../reviews/reconciliation";
import { createGitHubThread, findGitHubThread } from "../discussions/discussionThreads";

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
  const head = source === "local" ? "local_head" : "pr_head";
  const hunks: FollowUp[] = db
    .query<LogicalHunkRow, [string]>(
      `SELECT * FROM logical_hunks WHERE review_id=? AND follow_up=1 AND ${head} IS NOT NULL ORDER BY rowid`,
    )
    .all(reviewId)
    .map((row) => ({ ...toHunkIdentity(row), type: "hunk", source, head: row[head]! }));
  const threads = db
    .query<
      {
        id: string;
        kind: string | null;
        thread_key: string | null;
        github_id: number | null;
        label: string | null;
        path: string;
        side: "LEFT" | "RIGHT";
        line: number;
      },
      [string]
    >(`SELECT t.id,t.kind,t.thread_key,
    (SELECT github_id FROM review_messages WHERE thread_id=t.id AND github_kind='inline_comment' ORDER BY sequence,rowid LIMIT 1) AS github_id,
    COALESCE((SELECT body FROM review_messages WHERE thread_id=t.id AND remote_deleted_at IS NULL ORDER BY sequence,rowid LIMIT 1),a.excerpt) AS label,
    COALESCE(p.path,a.path) AS path,COALESCE(p.side,a.side) AS side,COALESCE(p.line,a.line) AS line
    FROM review_threads t JOIN thread_anchors a ON a.id=(SELECT max(id) FROM thread_anchors WHERE thread_id=t.id)
    LEFT JOIN thread_attachments p ON p.thread_id=t.id WHERE t.review_id=? AND t.follow_up=1 ORDER BY t.rowid`)
    .all(reviewId);
  return [
    ...hunks,
    ...threads.map((row): ThreadFollowUp => {
      const githubId =
        row.github_id ??
        (row.thread_key?.startsWith("inline:") ? Number(row.thread_key.slice(7)) : undefined);
      // The PR page shows GitHub threads and published review comments by their GitHub ID. Local
      // threads keep their own ID even when published, because the local discussion shows them.
      return {
        type: "thread",
        id: row.kind !== null && githubId !== undefined ? `github:${githubId}` : `local:${row.id}`,
        label: row.label?.slice(0, 120) || "Thread",
        location: { path: row.path, side: row.side, line: row.line },
        ...(githubId === undefined ? {} : { githubId }),
      };
    }),
  ];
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
      const id = findOrCreateLogicalHunk(db, reviewId, hunk);
      const column = source === "local" ? "local_head" : "pr_head";
      db.query(`UPDATE logical_hunks SET follow_up=?,${column}=? WHERE id=?`).run(
        Number(enabled),
        head,
        id,
      );
      if (enabled) reviewHunk(db, reviewId, hunk, head, new Date().toISOString());
      // A comparison fetched before this flag must not clear it, so bump the generations.
      // Leave the reconciled heads alone: they are the last classified comparison, and
      // clearing them makes the next one count every hunk as new changes.
      invalidateReconciliations(storage, reviewId);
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
 * The inbox runs this when GitHub reports a new head before a classified comparison
 * records it, such as while the review job owns classification. It deliberately writes
 * no comparison: it leaves `pr_reconciled_head`, `pr_reconciled_base` and unflagged
 * hunks' `pr_head` alone. `recordLatestHunks` compares the next classified diff against
 * them to decide whether a push brought new reviewable code.
 *
 * A flagged hunk missing from the diff stops showing as a PR follow-up (its `pr_head`
 * becomes NULL). Its flag clears only when the hunk is also gone from the local review,
 * as in `recordLatestHunks`. Returns false when a newer write superseded `token`.
 *
 * Until the classified comparison lands, `needsFollowUpDiff` stays true, so each inbox
 * cycle reads the diff again. That lasts only while thread sync skips classification.
 */
export function clearAbsentPrFollowUps(
  storage: Storage,
  reviewId: ReviewId,
  hunks: HunkIdentity[],
  token: HunkReconciliation,
): Promise<boolean> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      if (!currentReconciliation(storage, reviewId, "pr", token)) return false;
      const flagged = db
        .query<LogicalHunkRow, [string]>(
          "SELECT * FROM logical_hunks WHERE review_id=? AND follow_up=1 AND pr_head IS NOT NULL",
        )
        .all(reviewId);
      for (const row of flagged) {
        if (hunks.some((hunk) => matchesHunk(toHunkIdentity(row), hunk))) continue;
        db.query(
          "UPDATE logical_hunks SET pr_head=NULL,follow_up=CASE WHEN local_head IS NULL THEN 0 ELSE 1 END WHERE id=?",
        ).run(row.id);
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
      const stamp = storage.db.query<{ biff_changed_at_ms: number | null }, [string, number]>(
        `SELECT m.biff_changed_at_ms FROM review_messages m JOIN review_threads t ON t.id=m.thread_id
        WHERE t.review_id=? AND m.github_kind='inline_comment' AND m.github_id=?`,
      );
      for (const flag of followUps(storage, reviewId, "pr"))
        if (
          flag.type === "thread" &&
          flag.id.startsWith("github:") &&
          !ids.has(flag.id) &&
          (stamp.get(reviewId, Number(flag.id.slice(7)))?.biff_changed_at_ms ?? -1) < startedAt
        ) {
          flagThread(storage.db, reviewId, flag, false);
        }
    })(),
  );
}

/**
 * Attach a flag to canonical discussion identity, preserving anchor evidence if hydration is pending.
 *
 * A placeholder has no invented message body. GitHub hydration reuses its thread key and supplies real messages.
 */
function flagThread(db: Database, review: ReviewId, flag: ThreadFollowUp, enabled: boolean): void {
  const local = flag.id.startsWith("local:");
  const remoteId = local ? null : Number(flag.id.slice(7));
  let thread = local
    ? db
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM review_threads WHERE review_id=? AND id=?",
        )
        .get(review, flag.id.slice(6))?.id
    : findGitHubThread(db, review, remoteId!);
  if (!thread && !enabled) return;
  if (!thread && local) throw new Error("Thread not found");
  thread ??= createGitHubThread(db, review, "inline", `inline:${remoteId}`);
  if (!db.query("SELECT id FROM thread_anchors WHERE thread_id=?").get(thread)) {
    db.query(
      "INSERT INTO thread_anchors (thread_id,path,side,line,end_line,commit_id,excerpt) VALUES (?,?,?,?,?,'',?)",
    ).run(
      thread,
      flag.location.path,
      flag.location.side,
      flag.location.line,
      flag.location.line,
      flag.label,
    );
  }
  db.query("UPDATE review_threads SET follow_up=? WHERE id=?").run(Number(enabled), thread);
}
