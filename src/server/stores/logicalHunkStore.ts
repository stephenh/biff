import type { Database } from "bun:sqlite";
import type { ReviewedHunk } from "../../shared/reviews/logicalHunks";
import type { Comparison, SeenHunks } from "../../shared/reviews/logicalHunkObservations";
import { matchesHunk, type HunkIdentity } from "../../shared/diffs/hunkIdentity";
import type { HunkText, PatchHunk } from "../../shared/diffs/hunkText";
import type { ReviewId } from "../../shared/reviews/reviews";
import { queryReconciledCursors } from "./reviewStore";

interface LogicalHunkRow {
  id: string;
  path: string;
  hash: string;
  old_line: number;
  new_line: number;
  duplicate: number;
  follow_up: number;
  local_head: string | null;
  pr_head: string | null;
  kind: "" | "metadata";
  reviewed_head: string | null;
  reviewed_at: string | null;
  pr_reviewable: number;
  since_review: "existing" | "new" | null;
  diff_text: string | null;
  seen_at: string | null;
  /**
   * The unchanged lines around a hunk of the PR's current diff, or "" when it has none.
   *
   * They're null when the hunk isn't in that diff, or Biff hasn't saved them yet.
   */
  pr_context_before: string | null;
  pr_context_after: string | null;
}

/** The columns of a hunk row that make up its identity. */
type HunkIdentityRow = Pick<
  LogicalHunkRow,
  "path" | "hash" | "old_line" | "new_line" | "duplicate" | "kind"
>;

type SeenHunkRow = HunkIdentityRow & Pick<LogicalHunkRow, "id" | "seen_at">;

/** A hunk as one comparison observed it, with the coordinates of that observation. */
type LogicalHunkObservationRow = SeenHunkRow &
  Pick<LogicalHunkRow, "diff_text"> & { observed_old: number; observed_new: number };

/** A hunk row's ID and identity. */
export interface StoredHunk {
  id: string;
  identity: HunkIdentity;
}

/** A flagged hunk and its head in the requested source: `local_head` for a local review, `pr_head` for a PR. */
export interface FlaggedHunk extends StoredHunk {
  head: string;
}

/** A hunk one comparison observed. `observed` is its identity with the comparison's coordinates. */
export interface ObservedHunk {
  id: string;
  observed: HunkIdentity;
  seenAt: string | null;
  diffText: string | null;
}

/** A hunk of a PR's saved diff, and whether it counts toward review progress. */
export type SavedPatchHunk = PatchHunk & { reviewable: boolean };

/** A hunk labeled new or existing since the reader's last review. */
export interface SinceReviewHunk {
  identity: HunkIdentity;
  sinceReview: "existing" | "new";
  prHead: string | null;
}

/** One hunk by its ID, such as the hunk a comment anchor names. */
export function queryHunkById(db: Database, id: string): HunkIdentity | undefined {
  const row = db.query<LogicalHunkRow, [string]>("SELECT * FROM logical_hunks WHERE id=?").get(id);
  return row ? toHunkIdentity(row) : undefined;
}

/** Whether the review has recorded any hunk yet. */
export function queryHasHunks(db: Database, reviewId: ReviewId): boolean {
  return Boolean(db.query("SELECT id FROM logical_hunks WHERE review_id=? LIMIT 1").get(reviewId));
}

/** The review's hunks with this path and content hash, which `matchesHunk` then narrows. */
export function queryHunksWithContent(
  db: Database,
  reviewId: ReviewId,
  path: string,
  hash: string,
): StoredHunk[] {
  return queryHunkRowsWithContent(db, reviewId, path, hash).map((row) => ({
    id: row.id,
    identity: toHunkIdentity(row),
  }));
}

/**
 * Find or create the hunk row that approvals, comment anchors and flags share, metadata included.
 *
 * Returns the ID of the row that matches `hunk`, creating one if none does. When `hunk` is
 * a duplicate and the matching row isn't, it also marks the row as a duplicate.
 * I.e. a unique edit that moved from new line 10 to 40 reuses its line-10 row, while
 * a duplicate edit at line 40 only reuses a row recorded at line 40.
 */
export function upsertLogicalHunk(db: Database, review: ReviewId, hunk: HunkIdentity): string {
  // Rows with the same path and hash that `matchesHunk` accepts. When either side
  // is a duplicate, that means the same old and new line too.
  const candidates = queryHunksWithContent(db, review, hunk.path, hunk.hash).filter((row) =>
    matchesHunk(row.identity, hunk),
  );
  // Prefer a row at the same coordinates. Otherwise take the first match, which
  // only happens for unique content that moved; any such row is the same edit.
  const existing =
    candidates.find(
      (row) => row.identity.oldLine === hunk.oldLine && row.identity.newLine === hunk.newLine,
    ) ?? candidates[0];
  if (existing) {
    // The content now appears more than once, so mark the row a duplicate. Otherwise an approval
    // given while it was unique would also approve the other copies.
    if (hunk.duplicate && !existing.identity.duplicate)
      db.query("UPDATE logical_hunks SET duplicate=1 WHERE id=?").run(existing.id);
    return existing.id;
  }
  const id = crypto.randomUUID();
  db.query(
    "INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,kind) VALUES (?,?,?,?,?,?,?,?)",
  ).run(
    id,
    review,
    hunk.path,
    hunk.hash,
    hunk.oldLine,
    hunk.newLine,
    Number(hunk.duplicate),
    hunk.kind ?? "",
  );
  return id;
}

/** The review's approved hunks, each with the head and time of its approval. */
export function queryReviewedHunks(db: Database, review: ReviewId): ReviewedHunk[] {
  return db
    .query<LogicalHunkRow, [string]>(
      "SELECT * FROM logical_hunks WHERE review_id=? AND reviewed_at IS NOT NULL ORDER BY rowid",
    )
    .all(review)
    .map((row) => ({
      ...toHunkIdentity(row),
      head: row.reviewed_head!,
      reviewedAt: row.reviewed_at!,
    }));
}

/**
 * How many reviewable hunks the PR has at `head`, and how many of them are approved.
 *
 * It's undefined unless the last PR reconciliation classified this exact head and base.
 */
export function queryPrHunkProgress(
  db: Database,
  reviewId: ReviewId,
  head: string,
  base: string,
): { reviewed: number; total: number } | undefined {
  // Progress counts only when the last PR reconciliation ran at this head and base.
  const cursors = queryReconciledCursors(db, reviewId);
  if (cursors?.prHead !== head || cursors.prBase !== base) return undefined;
  // Old approvals and hunks only the local review has stay saved, but don't count here.
  return db
    .query<{ reviewed: number; total: number }, [string, string]>(`SELECT
    count(id) AS total, count(reviewed_at) AS reviewed
    FROM logical_hunks WHERE review_id=? AND pr_head=? AND pr_reviewable=1`)
    .get(reviewId, head)!;
}

/**
 * Approve or unapprove a hunk. Unapproving keeps the row, which comments and follow-ups refer to.
 *
 * It clears the approval on every row that matches the hunk, then upserts the hunk's row. An
 * approval then updates that row with the head, the time and the hunk's current coordinates.
 * Comment anchors keep their own coordinates, so approving a hunk never moves a comment.
 */
export function storeHunkApproval(
  db: Database,
  review: ReviewId,
  hunk: HunkIdentity,
  head: string,
  reviewedAt: string | null,
): void {
  // First clear the approval on every row that matches this hunk. The WHERE is
  // `matchesHunk` in SQL: when the row and the hunk are both unique, any
  // coordinates match; otherwise the old and new lines must be equal.
  db.query(`UPDATE logical_hunks SET reviewed_head=NULL,reviewed_at=NULL
    WHERE review_id=? AND path=? AND hash=? AND kind=? AND ((duplicate=0 AND ?=0) OR (old_line=? AND new_line=?))`).run(
    review,
    hunk.path,
    hunk.hash,
    hunk.kind ?? "",
    Number(hunk.duplicate),
    hunk.oldLine,
    hunk.newLine,
  );
  // Then find or create the one row this hunk maps to. An approval records the head and time on it.
  const id = upsertLogicalHunk(db, review, hunk);
  // Unreviewing is the clear above; the row exists so comments and follow-ups can refer to it.
  if (reviewedAt === null) return;
  db.query(
    "UPDATE logical_hunks SET reviewed_head=?,reviewed_at=?,old_line=?,new_line=?,duplicate=? WHERE id=?",
  ).run(head, reviewedAt, hunk.oldLine, hunk.newLine, Number(hunk.duplicate), id);
}

/** All hunks in a review, including hunks that both sources have stopped showing. */
export function queryLogicalHunks(db: Database, reviewId: ReviewId): LogicalHunkRow[] {
  return db
    .query<LogicalHunkRow, [string]>("SELECT * FROM logical_hunks WHERE review_id=?")
    .all(reviewId);
}

/** The first matching hunk in the destination review, or undefined if the source hunk can move intact. */
export function queryMatchingHunk(
  db: Database,
  reviewId: ReviewId,
  row: LogicalHunkRow,
): LogicalHunkRow | undefined {
  const identity = toHunkIdentity(row);
  return queryHunkRowsWithContent(db, reviewId, row.path, row.hash).find((candidate) =>
    matchesHunk(toHunkIdentity(candidate), identity),
  );
}

/** Move a hunk to another review without changing its ID. */
export function updateHunkReview(db: Database, id: string, reviewId: ReviewId): void {
  db.query("UPDATE logical_hunks SET review_id=? WHERE id=?").run(reviewId, id);
}

/** Combine both hunks' flags and heads. Keep the target's approval if both reviews approved the edit. */
export function updateMergedHunk(db: Database, row: LogicalHunkRow, target: LogicalHunkRow): void {
  // Keep the approval's coordinates and duplicate flag together. Otherwise a later lookup
  // could apply the approval to another occurrence of the same edit.
  const evidence = target.reviewed_at === null && row.reviewed_at !== null ? row : target;
  db.query(
    "UPDATE logical_hunks SET follow_up=?,local_head=?,pr_head=?,reviewed_head=?,reviewed_at=?,old_line=?,new_line=?,duplicate=?,pr_reviewable=? WHERE id=?",
  ).run(
    Number(Boolean(target.follow_up || row.follow_up)),
    target.local_head ?? row.local_head,
    target.pr_head ?? row.pr_head,
    evidence.reviewed_head,
    evidence.reviewed_at,
    evidence.old_line,
    evidence.new_line,
    evidence.duplicate,
    // Use pr_reviewable from the same row as pr_head because a different head can change what counts toward progress.
    target.pr_head !== null ? target.pr_reviewable : row.pr_reviewable,
    target.id,
  );
}

/** Fill in missing labels and text and keep the earliest time the reader saw the hunk. */
export function updateMergedHunkHistory(db: Database, row: LogicalHunkRow, targetId: string): void {
  db.query("UPDATE logical_hunks SET since_review=COALESCE(since_review,?) WHERE id=?").run(
    row.since_review,
    targetId,
  );
  updateMissingDiffText(db, targetId, row.diff_text);
  db.query(
    "UPDATE logical_hunks SET seen_at=CASE WHEN seen_at IS NULL OR ? < seen_at THEN ? ELSE seen_at END WHERE id=?",
  ).run(row.seen_at, row.seen_at, targetId);
}

/** Delete a hunk and its observations after the merge has copied its history. */
export function deleteLogicalHunk(db: Database, id: string): void {
  db.query("DELETE FROM logical_hunks WHERE id=?").run(id);
}

/**
 * Whether every reviewable hunk of one file at a recorded PR head is approved.
 *
 * Import-only hunks and auto-reviewed files have `pr_reviewable=0` and don't count. I.e. a file with
 * hunks A (approved), B (unapproved) and an import-only C is not reviewed; approving B reviews it.
 */
export function queryPrFileReviewed(
  db: Database,
  reviewId: ReviewId,
  path: string,
  head: string,
): boolean {
  return !db
    .query(
      "SELECT 1 FROM logical_hunks WHERE review_id=? AND path=? AND pr_head=? AND pr_reviewable=1 AND reviewed_at IS NULL",
    )
    .get(reviewId, path, head);
}

/** The IDs of the reviewable hunks at a PR head. With no head, `pr_head=NULL` matches nothing. */
export function queryReviewableHunkIds(
  db: Database,
  reviewId: ReviewId,
  prHead: string | null,
): Set<string> {
  return new Set(
    db
      .query<{ id: string }, [string, string | null]>(
        "SELECT id FROM logical_hunks WHERE review_id=? AND pr_head=? AND pr_reviewable=1",
      )
      .all(reviewId, prHead)
      .map((row) => row.id),
  );
}

/** Keep the first text seen for a hunk. A merge may supply null if the source lacks text. */
export function updateMissingDiffText(db: Database, id: string, diffText: string | null): void {
  db.query("UPDATE logical_hunks SET diff_text=COALESCE(diff_text,?) WHERE id=?").run(diffText, id);
}

/**
 * Save a hunk's text and the unchanged lines around it, as the PR's current diff shows them.
 *
 * It replaces text saved earlier. The hunk's hash ignores indentation, so a push that only indents
 * the hunk keeps its row but changes its text. Without `before` and `after`, Biff can't rebuild the
 * PR's patch from this hunk; see `queryPatchHunks`.
 */
export function updatePrDiffText(db: Database, id: string, text: HunkText): void {
  db.query(
    "UPDATE logical_hunks SET diff_text=?,pr_context_before=?,pr_context_after=? WHERE id=?",
  ).run(text.diffText, text.before?.join("") ?? null, text.after?.join("") ?? null, id);
}

/**
 * The hunks of the PR's diff from `base` to `head`, with the unchanged lines around them.
 *
 * It's undefined when Biff hasn't saved this whole diff. Line numbers come from this comparison's
 * observations, because a hunk's own columns keep the lines where Biff first saw it. It skips hunks
 * that appear only in the local checkout's diff, because jj can split a change differently from GitHub.
 */
export function queryPatchHunks(
  db: Database,
  reviewId: ReviewId,
  head: string,
  base: string,
): SavedPatchHunk[] | undefined {
  const cursors = queryReconciledCursors(db, reviewId);
  if (cursors?.prHead !== head || cursors.prBase !== base) return;
  const rows = db
    .query<
      Pick<LogicalHunkRow, "path" | "kind" | "pr_reviewable"> & {
        diff_text: string | null;
        pr_context_before: string | null;
        pr_context_after: string | null;
        observed_old: number | null;
        observed_new: number | null;
      },
      [string, string, string, string]
    >(`SELECT h.path,h.kind,h.pr_reviewable,h.diff_text,h.pr_context_before,h.pr_context_after,
      o.old_line AS observed_old,o.new_line AS observed_new
      FROM logical_hunks h LEFT JOIN logical_hunk_observations o ON o.logical_hunk_id=h.id
        AND o.comparison_head_sha=? AND o.comparison_base_sha=?
      WHERE h.review_id=? AND h.pr_head=?`)
    .all(head, base, reviewId, head);
  const hunks: SavedPatchHunk[] = [];
  for (const row of rows) {
    if (
      row.diff_text === null ||
      row.pr_context_before === null ||
      row.pr_context_after === null ||
      row.observed_old === null ||
      row.observed_new === null
    )
      return;
    hunks.push({
      path: row.path,
      ...(row.kind === "metadata" ? { kind: "metadata" as const } : {}),
      diffText: row.diff_text,
      oldLine: row.observed_old,
      newLine: row.observed_new,
      before: splitLines(row.pr_context_before),
      after: splitLines(row.pr_context_after),
      reviewable: Boolean(row.pr_reviewable),
    });
  }
  return hunks;
}

/** Record whether a classified PR diff counts this hunk toward progress. */
export function updatePrReviewable(db: Database, id: string, reviewable: boolean): void {
  db.query("UPDATE logical_hunks SET pr_reviewable=? WHERE id=?").run(Number(reviewable), id);
}

/**
 * Point present hunks at this source's head and clear the source from every other hunk.
 *
 * A hunk gone from both sources can no longer be followed up, so its flag clears too.
 */
export function updatePresence(
  db: Database,
  reviewId: ReviewId,
  source: "local" | "pr",
  present: Set<string>,
  head: string,
): void {
  // Which presence column this source owns. Only the PR's current diff needs unchanged lines.
  const column = source === "local" ? "local_head" : "pr_head";
  const clear = source === "pr" ? ",pr_context_before=NULL,pr_context_after=NULL" : "";
  for (const row of queryLogicalHunks(db, reviewId)) {
    // Present hunks point at this head; every other hunk is gone from this source.
    if (present.has(row.id))
      db.query(`UPDATE logical_hunks SET ${column}=? WHERE id=?`).run(head, row.id);
    else db.query(`UPDATE logical_hunks SET ${column}=NULL${clear} WHERE id=?`).run(row.id);
  }
  db.query(
    "UPDATE logical_hunks SET follow_up=0 WHERE review_id=? AND local_head IS NULL AND pr_head IS NULL",
  ).run(reviewId);
}

/** Flagged hunks visible from one source: a local review sees `local_head` presence, and a PR sees `pr_head`. */
export function queryFlaggedHunks(
  db: Database,
  reviewId: ReviewId,
  source: "local" | "pr",
): FlaggedHunk[] {
  const head = source === "local" ? "local_head" : "pr_head";
  return (
    db
      .query<LogicalHunkRow, [string]>(
        `SELECT * FROM logical_hunks WHERE review_id=? AND follow_up=1 AND ${head} IS NOT NULL ORDER BY rowid`,
      )
      .all(reviewId)
      // The WHERE keeps only rows that have this source's head, so `row[head]` is set.
      .map((row) => ({ id: row.id, identity: toHunkIdentity(row), head: row[head]! }))
  );
}

/** Whether any hunk of the review is flagged. */
export function queryHasFlaggedHunks(db: Database, reviewId: ReviewId): boolean {
  return Boolean(
    db.query("SELECT 1 FROM logical_hunks WHERE review_id=? AND follow_up=1").get(reviewId),
  );
}

/** Flag or unflag a hunk. */
export function updateFollowUp(db: Database, id: string, enabled: boolean): void {
  db.query("UPDATE logical_hunks SET follow_up=? WHERE id=?").run(Number(enabled), id);
}

/** Record the hunk as present at `head` in one source, unless a comparison already recorded it. */
export function updateMissingPresence(
  db: Database,
  id: string,
  source: "local" | "pr",
  head: string,
): void {
  const column = source === "local" ? "local_head" : "pr_head";
  db.query(`UPDATE logical_hunks SET ${column}=COALESCE(${column},?) WHERE id=?`).run(head, id);
}

/** Mark a flagged hunk gone from the PR. Its flag clears only when it is gone from the local review too. */
export function updatePrFollowUpGone(db: Database, id: string): void {
  db.query(
    "UPDATE logical_hunks SET pr_head=NULL,follow_up=CASE WHEN local_head IS NULL THEN 0 ELSE 1 END WHERE id=?",
  ).run(id);
}

/** The hunks present at a PR head. Submitting a review saves them as the hunks it covered. */
export function queryHunksAtPrHead(db: Database, reviewId: ReviewId, head: string): HunkIdentity[] {
  return db
    .query<LogicalHunkRow, [string, string]>(
      "SELECT * FROM logical_hunks WHERE review_id=? AND pr_head=?",
    )
    .all(reviewId, head)
    .map(toHunkIdentity);
}

/** Hunks labeled new or existing since the reader's last review. */
export function querySinceReviewHunks(db: Database, reviewId: ReviewId): SinceReviewHunk[] {
  return (
    db
      .query<LogicalHunkRow, [string]>(
        "SELECT * FROM logical_hunks WHERE review_id=? AND since_review IS NOT NULL ORDER BY rowid",
      )
      .all(reviewId)
      // The WHERE keeps only labeled rows, so `since_review` is set.
      .map((row) => ({
        identity: toHunkIdentity(row),
        sinceReview: row.since_review!,
        prHead: row.pr_head,
      }))
  );
}

/** Forget every since-review label. */
export function updateSinceReviewCleared(db: Database, reviewId: ReviewId): void {
  db.query(
    "UPDATE logical_hunks SET since_review=NULL WHERE review_id=? AND since_review IS NOT NULL",
  ).run(reviewId);
}

/** Label a hunk new since the reader's review, unless it already has a label. */
export function updateNewSinceReview(db: Database, id: string): void {
  db.query("UPDATE logical_hunks SET since_review='new' WHERE id=? AND since_review IS NULL").run(
    id,
  );
}

/** Label every hunk at the PR head as new, and every other hunk as unlabeled. */
export function updateSinceReviewReset(db: Database, reviewId: ReviewId): void {
  db.query(
    "UPDATE logical_hunks SET since_review=CASE WHEN pr_head IS NOT NULL THEN 'new' ELSE NULL END WHERE review_id=?",
  ).run(reviewId);
}

/** Label a hunk as existing at the reader's review, and as seen then unless it was seen earlier. */
export function updateExistingSinceReview(db: Database, id: string, seenAt: string): void {
  db.query(
    "UPDATE logical_hunks SET since_review='existing',seen_at=COALESCE(seen_at,?) WHERE id=?",
  ).run(seenAt, id);
}

/**
 * The hunks the reader has seen, each marked present when the displayed comparison observed it.
 *
 * Presence comes from that comparison, not from whichever linked source refreshed last.
 */
export function querySeenHunks(
  db: Database,
  reviewId: ReviewId,
  comparison: Comparison,
): SeenHunks {
  // Browsers poll this, so it reads no hunk text; a large review keeps a lot of it.
  const rows = db
    .query<
      SeenHunkRow & { present: number },
      [string, string, string]
    >(`SELECT h.id,h.path,h.hash,h.old_line,h.new_line,h.duplicate,h.kind,h.seen_at,
    EXISTS (SELECT 1 FROM logical_hunk_observations o WHERE o.logical_hunk_id=h.id
      AND o.comparison_head_sha=? AND o.comparison_base_sha=?) AS present
    FROM logical_hunks h WHERE h.review_id=? AND h.seen_at IS NOT NULL ORDER BY h.rowid`)
    .all(comparison.head, comparison.base, reviewId);
  return {
    ...comparison,
    hunks: rows.map((row) => ({
      ...toHunkIdentity(row),
      seenAt: row.seen_at!,
      present: Boolean(row.present),
    })),
  };
}

/** The review's hunks with this path and hash that a comparison observed, with the coordinates it saw. */
export function queryObservedHunks(
  db: Database,
  reviewId: ReviewId,
  identity: HunkIdentity,
  comparison: Comparison,
): ObservedHunk[] {
  return db
    .query<
      LogicalHunkObservationRow,
      [string, string, string, string, string]
    >(`SELECT h.id,h.path,h.hash,h.old_line,h.new_line,h.duplicate,h.kind,h.seen_at,h.diff_text,o.old_line AS observed_old,o.new_line AS observed_new
      FROM logical_hunks h JOIN logical_hunk_observations o ON o.logical_hunk_id=h.id
      WHERE h.review_id=? AND h.path=? AND h.hash=? AND o.comparison_head_sha=? AND o.comparison_base_sha=?`)
    .all(reviewId, identity.path, identity.hash, comparison.head, comparison.base)
    .map((row) => ({
      id: row.id,
      observed: { ...toHunkIdentity(row), oldLine: row.observed_old, newLine: row.observed_new },
      seenAt: row.seen_at,
      diffText: row.diff_text,
    }));
}

/** Record when the reader first saw a hunk. */
export function updateSeenAt(db: Database, id: string, seenAt: string): void {
  db.query("UPDATE logical_hunks SET seen_at=? WHERE id=?").run(seenAt, id);
}

/**
 * Whether a hunk at this PR head lacks its text or the unchanged lines around it, or has no
 * observation for this comparison.
 *
 * Recording the comparison again fills them in, without resetting progress.
 */
export function queryNeedsHunkHistory(
  db: Database,
  reviewId: ReviewId,
  head: string,
  base: string,
): boolean {
  return Boolean(
    db
      .query(`SELECT h.id FROM logical_hunks h WHERE h.review_id=? AND h.pr_head=?
    AND (h.diff_text IS NULL OR h.pr_context_before IS NULL OR NOT EXISTS (SELECT 1 FROM logical_hunk_observations o WHERE o.logical_hunk_id=h.id AND o.comparison_head_sha=? AND o.comparison_base_sha=?)) LIMIT 1`)
      .get(reviewId, head, head, base),
  );
}

/** Load candidates by path and hash before `matchesHunk` checks the kind and duplicate coordinates. */
function queryHunkRowsWithContent(
  db: Database,
  reviewId: ReviewId,
  path: string,
  hash: string,
): LogicalHunkRow[] {
  return db
    .query<LogicalHunkRow, [string, string, string]>(
      "SELECT * FROM logical_hunks WHERE review_id=? AND path=? AND hash=?",
    )
    .all(reviewId, path, hash);
}

/** Split saved text into lines that keep their line breaks. Empty text has no lines. */
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** A saved row's hunk identity: path, hash, coordinates and duplicate flag, without the row's ID. */
function toHunkIdentity(row: HunkIdentityRow): HunkIdentity {
  return {
    path: row.path,
    hash: row.hash,
    oldLine: row.old_line,
    newLine: row.new_line,
    duplicate: Boolean(row.duplicate),
    ...(row.kind === "metadata" ? { kind: "metadata" as const } : {}),
  };
}
