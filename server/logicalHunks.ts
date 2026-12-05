import type { Database } from "bun:sqlite";
import { matchesChange, type ChangeIdentity, type ReviewedChange } from "../shared/progress";
import type { Storage } from "./storage";
import { reviewPr, type ReviewId } from "./reviewStore";
import {
  beginReconciliation,
  currentReconciliation,
  type HunkReconciliation,
} from "./reconciliation";
import { parsePatchFiles } from "@pierre/diffs";
import { identifyChanges, identifyMetadata } from "../shared/changeProgress";
import { splitSemanticChanges } from "../shared/semanticChanges";
import { recordReviewableChanges } from "./reviewChanges";
import { invalidateSinceReview, latestSubmittedReview } from "./sinceReview";
import { captureHunkTexts, type HunkText } from "../shared/hunkText";
import { observeHunk } from "./hunkHistory";

export interface LogicalHunk {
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
}

/**
 * Share identity between approvals, comment anchors, and flags, including non-text review units.
 *
 * Returns the ID of the row that matches `change`, creating one if none does. When `change` is
 * a duplicate and the matching row isn't, it also marks the row as a duplicate.
 * I.e. a unique edit that moved from new line 10 to 40 reuses its line-10 row, while
 * a duplicate edit at line 40 only reuses a row recorded at line 40.
 */
export function findOrCreateLogicalHunk(
  db: Database,
  review: ReviewId,
  change: ChangeIdentity,
): string {
  // Rows with the same path and hash that `matchesChange` accepts. When either side
  // is a duplicate, that means the same old and new line too.
  const candidates = db
    .query<LogicalHunk, [string, string, string]>(
      "SELECT * FROM logical_hunks WHERE review_id=? AND path=? AND hash=?",
    )
    .all(review, change.path, change.hash)
    .filter((row) => matchesChange(hunkIdentity(row), change));
  // Prefer a row at the same coordinates. Otherwise take the first match, which
  // only happens for unique content that moved; any such row is the same edit.
  const existing =
    candidates.find((row) => row.old_line === change.oldLine && row.new_line === change.newLine) ??
    candidates[0];
  if (existing) {
    // Once content is duplicated, its old unique receipt must not approve another occurrence.
    if (change.duplicate && !existing.duplicate)
      db.query("UPDATE logical_hunks SET duplicate=1 WHERE id=?").run(existing.id);
    return existing.id;
  }
  const id = crypto.randomUUID();
  db.query(
    "INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,kind) VALUES (?,?,?,?,?,?,?,?)",
  ).run(
    id,
    review,
    change.path,
    change.hash,
    change.oldLine,
    change.newLine,
    Number(change.duplicate),
    change.kind ?? "",
  );
  return id;
}

/** Keep duplicate-disambiguation coordinates separate from the stable synthetic ID. */
export function hunkIdentity(
  row: Pick<LogicalHunk, "path" | "hash" | "old_line" | "new_line" | "duplicate" | "kind">,
): ChangeIdentity {
  return {
    path: row.path,
    hash: row.hash,
    oldLine: row.old_line,
    newLine: row.new_line,
    duplicate: Boolean(row.duplicate),
    ...(row.kind === "metadata" ? { kind: "metadata" as const } : {}),
  };
}

/** Keep the existing approval API while storing its evidence on the canonical unit. */
function reviewedHunks(db: Database, review: ReviewId): ReviewedChange[] {
  return db
    .query<LogicalHunk, [string]>(
      "SELECT * FROM logical_hunks WHERE review_id=? AND reviewed_at IS NOT NULL ORDER BY rowid",
    )
    .all(review)
    .map((row) => ({
      ...hunkIdentity(row),
      head: row.reviewed_head!,
      reviewedAt: row.reviewed_at!,
    }));
}

/** Count only a complete, classified PR comparison that still matches GitHub's head and base. */
export function prHunkProgress(
  db: Database,
  reviewId: ReviewId,
  head: string,
  base: string,
): { reviewed: number; total: number } | undefined {
  // Old approvals and local-only units remain durable, but must not inflate this PR's progress.
  return (
    db
      .query<{ reviewed: number; total: number }, [string, string, string]>(`SELECT
    count(h.id) AS total, count(h.reviewed_at) AS reviewed
    FROM reviews r LEFT JOIN logical_hunks h ON h.review_id=r.id AND h.pr_head=r.pr_reconciled_head AND h.pr_reviewable=1
    WHERE r.id=? AND r.pr_reconciled_head=? AND r.pr_reconciled_base=? GROUP BY r.id`)
      .get(reviewId, head, base) ?? undefined
  );
}

/**
 * Change approval state without deleting an entity referenced by comments or follow-ups.
 *
 * An explicit approval retains the user's latest duplicate-disambiguation coordinates. Anchors keep
 * their original coordinates separately, so a new approval cannot move an existing comment.
 */
export function reviewHunk(
  db: Database,
  review: ReviewId,
  change: ChangeIdentity,
  head: string,
  reviewedAt: string | null,
): void {
  // First clear the approval on every row that matches this change. The WHERE is
  // `matchesChange` in SQL: when the row and the change are both unique, any
  // coordinates match; otherwise the old and new lines must be equal.
  db.query(`UPDATE logical_hunks SET reviewed_head=NULL,reviewed_at=NULL
    WHERE review_id=? AND path=? AND hash=? AND kind=? AND ((duplicate=0 AND ?=0) OR (old_line=? AND new_line=?))`).run(
    review,
    change.path,
    change.hash,
    change.kind ?? "",
    Number(change.duplicate),
    change.oldLine,
    change.newLine,
  );
  // Then find or create the one row this change maps to. An approval records the head and time on it.
  const id = findOrCreateLogicalHunk(db, review, change);
  // Unreviewing is the clear above; the row exists so comments and follow-ups can refer to it.
  if (reviewedAt === null) return;
  db.query(
    "UPDATE logical_hunks SET reviewed_head=?,reviewed_at=?,old_line=?,new_line=?,duplicate=? WHERE id=?",
  ).run(head, reviewedAt, change.oldLine, change.newLine, Number(change.duplicate), id);
}

/**
 * Merge source observations, approvals, and flags before retiring a linked review.
 *
 * Anchors retain their own original coordinates; only their logical identity changes when two rows match.
 */
export function mergeLogicalHunks(db: Database, from: ReviewId, to: ReviewId): void {
  for (const row of db
    .query<LogicalHunk, [string]>("SELECT * FROM logical_hunks WHERE review_id=?")
    .all(from)) {
    const target = db
      .query<LogicalHunk, [string]>("SELECT * FROM logical_hunks WHERE review_id=?")
      .all(to)
      .find((candidate) => matchesChange(hunkIdentity(candidate), hunkIdentity(row)));
    if (!target) {
      db.query("UPDATE logical_hunks SET review_id=? WHERE id=?").run(to, row.id);
      continue;
    }
    const evidence = target.reviewed_at !== null ? target : row.reviewed_at !== null ? row : target;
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
      target.pr_head !== null ? target.pr_reviewable : row.pr_reviewable,
      target.id,
    );
    db.query("UPDATE thread_anchors SET hunk_id=? WHERE hunk_id=?").run(target.id, row.id);
    db.query("UPDATE logical_hunks SET since_review=COALESCE(since_review,?) WHERE id=?").run(
      row.since_review,
      target.id,
    );
    db.query("UPDATE logical_hunks SET diff_text=COALESCE(diff_text,?) WHERE id=?").run(
      row.diff_text,
      target.id,
    );
    db.query(
      "UPDATE logical_hunks SET seen_at=CASE WHEN seen_at IS NULL OR ? < seen_at THEN ? ELSE seen_at END WHERE id=?",
    ).run(row.seen_at, row.seen_at, target.id);
    db.query(`INSERT INTO logical_hunk_observations (logical_hunk_id,comparison_head_sha,comparison_base_sha,observed_at,old_line,new_line)
      SELECT ?,comparison_head_sha,comparison_base_sha,observed_at,old_line,new_line FROM logical_hunk_observations WHERE logical_hunk_id=?
      ON CONFLICT(logical_hunk_id,comparison_head_sha,comparison_base_sha) DO NOTHING`).run(
      target.id,
      row.id,
    );
    db.query("DELETE FROM logical_hunks WHERE id=?").run(row.id);
  }
  db.query("UPDATE reviews SET local_reconciled_head=NULL,pr_reconciled_head=NULL WHERE id=?").run(
    to,
  );
}

/** Read approvals through local/PR aliases after previously admitted writes. */
export function hunkApprovals(storage: Storage, reviewId: ReviewId): Promise<ReviewedChange[]> {
  return storage.serialize("review", async () => reviewedHunks(storage.db, reviewId));
}

/**
 * Commit a batch of approvals atomically.
 *
 * This deliberately leaves in-flight hunk recording alone, because recording never writes approvals.
 */
export function updateHunkApprovals(
  storage: Storage,
  reviewId: ReviewId,
  changes: { identity: ChangeIdentity; reviewed: boolean }[],
  head: string,
): Promise<ReviewedChange[]> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      for (const change of changes) {
        reviewHunk(
          storage.db,
          reviewId,
          change.identity,
          head,
          change.reviewed ? new Date().toISOString() : null,
        );
      }
      return reviewedHunks(storage.db, reviewId);
    })(),
  );
}

/** Capture the shared generation before fetching comparison evidence. */
export function beginHunkReconciliation(
  storage: Storage,
  reviewId: ReviewId,
  source: "local" | "pr",
): HunkReconciliation {
  return beginReconciliation(storage, reviewId, source);
}

/** One hunk in the latest diff, with its text and, for classified PR diffs, whether it counts toward progress. */
export type LatestHunk = ChangeIdentity & { reviewable?: boolean; text?: HunkText };

/**
 * Parse a patch into hunks without classifying import-only hunks.
 *
 * Without `reviewable`, recordLatestHunks leaves pr_reviewable unchanged, so only classifyPrHunks can change PR totals.
 */
export async function parsePatchHunks(patch: string, head: string): Promise<LatestHunk[]> {
  const files = patch.trim()
    ? parsePatchFiles(patch, undefined, true).flatMap((entry) => entry.files)
    : [];
  if (patch.trim() && !files.length) throw new Error("Could not identify hunks from this diff");
  const semantic = splitSemanticChanges(files);
  const blocks = await identifyChanges(semantic);
  const metadata = await identifyMetadata(semantic, head);
  const texts = captureHunkTexts(semantic, blocks, metadata);
  return [...blocks, ...metadata].map((unit) => ({ ...unit, text: texts.get(unit) }));
}

/**
 * Record which hunks the latest diff contains for one source, and mark every other hunk as gone from it.
 *
 * Only a complete diff may call this, because absence clears presence and follow-up flags. Presence in
 * the other source is untouched. Generations reject stale fetches and same-head flag reversals. Durable
 * reconciled heads resume this work after a restart, when no in-flight network requests can survive.
 */
export function recordLatestHunks(
  storage: Storage,
  reviewId: ReviewId,
  blocks: LatestHunk[],
  head: string,
  source: "local" | "pr",
  token: HunkReconciliation,
  base?: string,
): Promise<boolean> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      // PR-side reader state (`pr_user_state`, submitted reviews) is keyed by the PR, such as `owner/name/12`.
      const pr = reviewPr(db, reviewId) ?? "";
      if (!currentReconciliation(storage, reviewId, source, token)) return false;
      // Which presence column this source owns.
      const column = source === "local" ? "local_head" : "pr_head";
      // The PR reconciliation before this one, read before it is overwritten below.
      const previous = db
        .query<
          { pr_reconciled_head: string | null; pr_reconciled_base: string | null; closed: number },
          [string]
        >("SELECT pr_reconciled_head,pr_reconciled_base,closed FROM reviews WHERE id=?")
        .get(reviewId);
      // The reviewable units at the previous PR head. A reviewable unit outside this
      // set is new work. With no previous head, `pr_head=NULL` matches nothing.
      const previousUnits = new Set(
        db
          .query<{ id: string }, [string, string | null]>(
            "SELECT id FROM logical_hunks WHERE review_id=? AND pr_head=? AND pr_reviewable=1",
          )
          .all(reviewId, previous?.pr_reconciled_head ?? null)
          .map((row) => row.id),
      );
      const viewer = db
        .query<{ changes_viewer: string | null }, [string]>(
          "SELECT changes_viewer FROM pr_user_state WHERE id=?",
        )
        .get(pr)?.changes_viewer;
      if (source === "pr" && viewer) invalidateSinceReview(db, reviewId, viewer);
      // Truthy when the viewer has submitted a review with a known base. Then hunks
      // seen for the first time are marked as new since that review.
      const hasSubmittedReview =
        source === "pr" && viewer && latestSubmittedReview(db, pr, viewer)?.comparison_base_sha;
      // Completion must include units nobody has interacted with yet.
      const present = new Set<string>();
      let newReviewableChanges = false;
      const observedAt = new Date().toISOString();
      for (const block of blocks) {
        const id = findOrCreateLogicalHunk(db, reviewId, block);
        // With a base, record a full observation of this comparison. Without one,
        // only keep the first text seen for the hunk.
        if (block.text) {
          if (base !== undefined) observeHunk(db, id, head, base, block.text, observedAt);
          else
            db.query("UPDATE logical_hunks SET diff_text=COALESCE(diff_text,?) WHERE id=?").run(
              block.text.diffText,
              id,
            );
        }
        present.add(id);
        if (hasSubmittedReview)
          db.query(
            "UPDATE logical_hunks SET since_review='new' WHERE id=? AND since_review IS NULL",
          ).run(id);
        if (block.reviewable && !previousUnits.has(id)) newReviewableChanges = true;
        // Only a classified PR diff sets `reviewable`; otherwise leave the stored flag.
        if (source === "pr" && block.reviewable !== undefined)
          db.query("UPDATE logical_hunks SET pr_reviewable=? WHERE id=?").run(
            Number(block.reviewable),
            id,
          );
      }
      for (const row of db
        .query<LogicalHunk, [string]>("SELECT * FROM logical_hunks WHERE review_id=?")
        .all(reviewId)) {
        // Present hunks point at this head; every other hunk is gone from this source.
        db.query(`UPDATE logical_hunks SET ${column}=? WHERE id=?`).run(
          present.has(row.id) ? head : null,
          row.id,
        );
      }
      // A hunk gone from both sources can no longer be followed up.
      db.query(
        "UPDATE logical_hunks SET follow_up=0 WHERE review_id=? AND local_head IS NULL AND pr_head IS NULL",
      ).run(reviewId);
      const cursor = source === "local" ? "local_reconciled_head" : "pr_reconciled_head";
      db.query(`UPDATE reviews SET ${cursor}=? WHERE id=?`).run(head, reviewId);
      // Only `recordPrHunks` passes a base for PR runs; a PR run without one clears it.
      if (source === "pr")
        db.query("UPDATE reviews SET pr_reconciled_base=? WHERE id=?").run(base ?? null, reviewId);
      // Only complete, classified PR comparisons can create attention. A first inventory is not a change.
      // All five must hold:
      // - the diff is the PR's, not a local one;
      // - it has a base, which only the classified comparison in `recordPrHunks` passes;
      // - the previous PR run also had a base, so this is not the first inventory;
      // - the PR was open before this run;
      // - a reviewable unit appeared that the previous PR head did not have.
      if (
        source === "pr" &&
        base &&
        previous?.pr_reconciled_base &&
        !previous.closed &&
        newReviewableChanges
      ) {
        recordReviewableChanges(db, pr);
      }
      return true;
    })(),
  );
}

/**
 * Whether every reviewable hunk of one file at a recorded PR head is approved.
 *
 * Import-only hunks and auto-reviewed files have `pr_reviewable=0` and don't count. I.e. a file with
 * hunks A (approved), B (unapproved) and an import-only C is not reviewed; approving B reviews it.
 */
export function prFileReviewed(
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

/** Classification covers both sides of the complete PR comparison. */
export function needsPrComparison(
  storage: Storage,
  reviewId: ReviewId,
  head: string,
  base: string,
): boolean {
  return !storage.db
    .query("SELECT id FROM reviews WHERE id=? AND pr_reconciled_head=? AND pr_reconciled_base=?")
    .get(reviewId, head, base);
}

/** Background follow-up refreshes need a diff only when the flagged PR head changed. */
export function needsFollowUpDiff(storage: Storage, reviewId: ReviewId, head: string): boolean {
  return Boolean(
    storage.db
      .query(`SELECT id FROM reviews WHERE id=? AND pr_reconciled_head IS NOT ?
    AND EXISTS (SELECT 1 FROM logical_hunks WHERE review_id=reviews.id AND follow_up=1)`)
      .get(reviewId, head),
  );
}
