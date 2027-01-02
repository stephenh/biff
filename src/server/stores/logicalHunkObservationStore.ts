import type { Database } from "bun:sqlite";
import type {
  Comparison,
  HunkHistory,
  HunkObservation,
} from "../../shared/reviews/logicalHunkObservations";
import type { HunkText } from "../../shared/diffs/hunkText";
import type { ReviewId } from "../../shared/reviews/reviews";

/** Copy missing observations. When both hunks recorded a comparison, keep the target's entire observation. */
export function insertMergedHunkObservations(
  db: Database,
  sourceId: string,
  targetId: string,
): void {
  db.query(`INSERT INTO logical_hunk_observations (logical_hunk_id,comparison_head_sha,comparison_base_sha,observed_at,old_line,new_line)
      SELECT ?,comparison_head_sha,comparison_base_sha,observed_at,old_line,new_line FROM logical_hunk_observations WHERE logical_hunk_id=?
      ON CONFLICT(logical_hunk_id,comparison_head_sha,comparison_base_sha) DO NOTHING`).run(
    targetId,
    sourceId,
  );
}

/** Keep the first observation for this hunk and comparison, including its time and coordinates. */
export function insertHunkObservation(
  db: Database,
  id: string,
  head: string,
  base: string,
  text: HunkText,
  observedAt: string | null,
): void {
  db.query(`INSERT INTO logical_hunk_observations (logical_hunk_id,comparison_head_sha,comparison_base_sha,observed_at,old_line,new_line)
    VALUES (?,?,?,?,?,?) ON CONFLICT(logical_hunk_id,comparison_head_sha,comparison_base_sha) DO NOTHING`).run(
    id,
    head,
    base,
    observedAt,
    text.oldLine,
    text.newLine,
  );
}

/**
 * Record where a PR's diff shows a hunk, replacing any lines saved for the same comparison.
 *
 * A linked local checkout saves the same head and base from its own diff, usually first. jj can
 * place an edit differently: for a deleted line that repeats, it may choose line 12 where GitHub
 * chooses 11. Biff rebuilds the PR's patch from these lines, so GitHub's must win.
 */
export function upsertHunkObservation(
  db: Database,
  id: string,
  head: string,
  base: string,
  text: HunkText,
  observedAt: string,
): void {
  db.query(`INSERT INTO logical_hunk_observations (logical_hunk_id,comparison_head_sha,comparison_base_sha,observed_at,old_line,new_line)
    VALUES (?,?,?,?,?,?) ON CONFLICT(logical_hunk_id,comparison_head_sha,comparison_base_sha)
    DO UPDATE SET old_line=excluded.old_line,new_line=excluded.new_line`).run(
    id,
    head,
    base,
    observedAt,
    text.oldLine,
    text.newLine,
  );
}

/** A text hunk at its observed coordinates, which can differ from the first time it appeared. */
export type ComparisonHunk = HunkText & {
  hash: string;
  head: string;
  base: string;
  /**
   * Comma-separated `head:base` pairs where this addition appeared before the first line.
   * Null for current hunks and for earlier hunks that started elsewhere.
   */
  comparisons: string | null;
  duplicate: number;
} & ({ source: "current" } | { source: "approved" | "seen"; baselineAt: string });

/**
 * Read the current hunks and earlier approved versions in this file.
 *
 * With `includeSeen`, also consider versions the reader saw without approving them.
 * Biff records when the reader first saw each version, but not its head. Use the latest
 * observation at or before that time. Require a single position on the current base.
 * Otherwise a background refresh could move an edit while the reader has the old PR open.
 *
 * Keep the approval's original head and base. After a rebase, use the position where Biff
 * saw that same logical hunk on the current base. I.e. if line 5 became line 10, compare
 * the next edit at line 10. Use that position only if Biff saw the hunk at the same
 * base line on every push where it appeared on the current base. Pick one observation
 * by ID so repeated pushes count as one candidate.
 *
 * An insertion before the first line (gap zero) needs no translation across bases.
 * Skip a version if Biff saw the same hunk against two bases at the chosen head.
 * For additions at gap zero, include the other comparisons that contained them.
 * This lets the matcher tell a separate paragraph from a later rewrite.
 */
export function queryComparisonHunks(
  db: Database,
  review: ReviewId,
  path: string,
  comparison: Comparison,
  includeSeen = false,
): ComparisonHunk[] {
  return db
    .query<ComparisonHunk, [string, string, string, string, number]>(`
    WITH current(head,base) AS (VALUES (?,?))
    SELECT h.hash,h.duplicate,h.diff_text AS diffText,
      CASE WHEN o.comparison_head_sha=current.head THEN 'current'
        WHEN h.reviewed_at IS NOT NULL THEN 'approved' ELSE 'seen' END AS source,
      coalesce(h.reviewed_at,h.seen_at) AS baselineAt,
      o.comparison_head_sha AS head,o.comparison_base_sha AS base,pos.old_line AS oldLine,pos.new_line AS newLine,
      CASE WHEN o.old_line=0 AND o.comparison_head_sha<>current.head THEN (
        SELECT group_concat(seen.comparison_head_sha || ':' || seen.comparison_base_sha)
        FROM logical_hunk_observations seen WHERE seen.logical_hunk_id=h.id AND seen.old_line=0
      ) END AS comparisons
    FROM current CROSS JOIN logical_hunks h JOIN logical_hunk_observations o ON o.logical_hunk_id=h.id
    JOIN logical_hunk_observations pos ON pos.id=CASE
      WHEN o.comparison_head_sha=current.head OR (o.comparison_base_sha=current.base AND h.reviewed_head IS NOT NULL)
        OR (o.old_line=0 AND o.comparison_base_sha<>current.base) THEN o.id
      ELSE (
        SELECT min(seen.id) FROM logical_hunk_observations seen
        WHERE seen.logical_hunk_id=h.id AND seen.comparison_base_sha=current.base
        HAVING min(seen.old_line)=max(seen.old_line)
      ) END
    WHERE h.review_id=? AND h.path=? AND h.kind='' AND h.diff_text IS NOT NULL
      AND o.comparison_head_sha IN (current.head, coalesce(h.reviewed_head,
        CASE WHEN ? AND h.seen_at IS NOT NULL THEN (
          SELECT seen.comparison_head_sha FROM logical_hunk_observations seen
          WHERE seen.logical_hunk_id=h.id AND seen.observed_at<=h.seen_at
          ORDER BY seen.observed_at DESC,seen.id DESC LIMIT 1
        ) END))
      AND (o.comparison_head_sha<>current.head OR o.comparison_base_sha=current.base)
      AND (o.comparison_head_sha=current.head OR NOT EXISTS (
        SELECT 1 FROM logical_hunk_observations other WHERE other.logical_hunk_id=h.id
          AND (other.comparison_head_sha=current.head AND other.comparison_base_sha=current.base
            OR other.comparison_head_sha=o.comparison_head_sha AND other.comparison_base_sha<>o.comparison_base_sha)
      ))
    ORDER BY pos.new_line`)
    .all(comparison.head, comparison.base, review, path, Number(includeSeen));
}

/** Earlier versions of one file's hunks, for the history pane. Other files' text isn't loaded. */
export function queryHunkHistory(
  db: Database,
  reviewId: ReviewId,
  path: string,
  comparison?: Comparison,
): HunkHistory {
  // Coordinates group nearby edits for browsing; they never establish hunk ancestry.
  const absent = comparison
    ? `NOT EXISTS (SELECT 1 FROM logical_hunk_observations current WHERE current.logical_hunk_id=h.id
    AND current.comparison_head_sha=? AND current.comparison_base_sha=?)`
    : "h.pr_head IS NULL";
  const parameters = [reviewId, path, ...(comparison ? [comparison.head, comparison.base] : [])];
  const observations = db
    .query<
      HunkObservation,
      string[]
    >(`SELECT o.id,h.id AS hunkId,h.path,h.kind,h.diff_text AS diffText,
    o.comparison_head_sha AS head,o.comparison_base_sha AS base,o.observed_at AS observedAt,o.old_line AS oldLine,o.new_line AS newLine
    FROM logical_hunks h JOIN logical_hunk_observations o ON o.logical_hunk_id=h.id
    WHERE h.review_id=? AND h.path=? AND h.seen_at IS NOT NULL AND ${absent} AND h.diff_text IS NOT NULL ORDER BY o.observed_at,o.id`)
    .all(...parameters);
  const missing = db
    .query<{ count: number }, string[]>(`SELECT count(*) AS count FROM logical_hunks h
    WHERE h.review_id=? AND h.path=? AND h.seen_at IS NOT NULL AND ${absent}
      AND (h.diff_text IS NULL OR NOT EXISTS (SELECT 1 FROM logical_hunk_observations o WHERE o.logical_hunk_id=h.id))`)
    .get(...parameters)!.count;
  return { observations, missing };
}
