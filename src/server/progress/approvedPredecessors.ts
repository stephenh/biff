import { diffChars } from "diff";
import { normalizeIndentation } from "../../shared/diffs/hunkIdentity";
import { hunkLineCounts } from "../../shared/diffs/hunkText";
import { isProse, savedChange } from "../../shared/progress/hunkHistory";
import type { ComparisonHunk } from "./hunkStore";

type Candidate = ComparisonHunk & ReturnType<typeof savedChange>;
type Approval = Candidate & { reviewedAt: string };
type Predecessor = { hash: string; before: string[] };

/**
 * Match one file's hunks to approved versions, never to merely seen ones.
 *
 * A replacement must have the same latest approval on every base line it touches.
 * Insertions have no base lines, so match paragraphs separately at each gap.
 */
export function approvedPredecessors(rows: ComparisonHunk[], head: string): Predecessor[] {
  const { replacements, byLine, gaps, skipped } = indexHunks(rows, head);
  const result: Predecessor[] = [];
  for (const target of replacements) {
    const latest = latestApproval(byLine.get(target.oldLine));
    // If the latest approval removed the setting entirely, there is no old value to strike.
    if (!latest?.added.length || latest.oldLine !== target.oldLine) continue;
    if (latest.deleted.length !== target.deleted.length) continue;

    // I.e. for a replacement at lines 9–10, a later edit to just line 10 rules out
    // the match on line 9. The current hunk and the latest approval must replace the same base text.
    const sameBase = target.deleted.every(
      (line, i) =>
        !skipped.has(target.oldLine + i) &&
        (i === 0 || latestApproval(byLine.get(target.oldLine + i)) === latest) &&
        normalizeIndentation(line) === normalizeIndentation(latest.deleted[i]),
    );
    if (sameBase) result.push({ hash: target.hash, before: latest.added });
  }

  for (const [line, gap] of gaps) {
    if (!gap.current.length || !gap.approved.length || skipped.has(line)) continue;
    for (const match of matchInsertions(gap.current, gap.approved)) result.push(match);
  }
  return result;
}

/**
 * Index approvals by the base lines they replace or the gap where they insert text.
 *
 * An insertion after line 10 and a replacement of line 10 share an oldLine, but they
 * describe different edits. Keep their candidates separate.
 */
function indexHunks(rows: ComparisonHunk[], head: string) {
  const replacements: Candidate[] = [];
  const byLine = new Map<number, Approval[]>();
  const gaps = new Map<number, { current: Candidate[]; approved: Approval[] }>();
  const skipped = new Set<number>();
  for (const row of rows) {
    // Skip an entire base position rather than falling through to an older, smaller approval.
    // 16,384 UTF-16 units cover roughly 200 lines of 80 ASCII characters. The marker means
    // a missing final newline, which isn't visible in an inline character comparison.
    if (row.diffText.length > 16_384 || row.diffText.includes("\n\\")) {
      // A pure insertion has no deleted lines but still occupies one gap.
      const count = Math.max(1, hunkLineCounts(row.diffText).old);
      for (let i = 0; i < count; i++) skipped.add(row.oldLine + i);
      continue;
    }
    const hunk = { ...row, ...savedChange(row) };
    if (!hunk.deleted.length) {
      const gap = gaps.get(row.oldLine) ?? { current: [], approved: [] };
      if (row.head === head) gap.current.push(hunk);
      else if (row.reviewedAt) gap.approved.push({ ...hunk, reviewedAt: row.reviewedAt });
      gaps.set(row.oldLine, gap);
    } else if (row.head === head) {
      if (hunk.added.length && !hunk.duplicate) replacements.push(hunk);
    } else if (row.reviewedAt) {
      // Index even a pure deletion. I.e. deleting lines 9–10 supersedes an edit to line 10.
      const approval = { ...hunk, reviewedAt: row.reviewedAt };
      for (let line = row.oldLine; line < row.oldLine + hunk.deleted.length; line++) {
        const approvals = byLine.get(line) ?? [];
        approvals.push(approval);
        byLine.set(line, approvals);
      }
    }
  }

  return { replacements, byLine, gaps, skipped };
}

/**
 * Match paragraphs inserted at the same gap. In a new file every paragraph starts at gap zero.
 *
 * A line or phrase identifies one current paragraph, or null if it appears in several.
 * I.e. two paragraphs ending with `return true;` can't use that line to tell them apart.
 */
function matchInsertions(current: Candidate[], approved: Approval[]) {
  const owners = new Map<string, Candidate | null>();
  for (const row of current) {
    for (const anchor of anchors(row)) owners.set(anchor, owners.has(anchor) ? null : row);
  }

  const matches = new Map<Candidate, Approval[]>();
  let ambiguousSince = "";
  const unmatched = new Map<string, string>();
  for (const old of approved) {
    const keys = [...anchors(old)];
    const targets = new Set(keys.map((anchor) => owners.get(anchor)).filter((row) => !!row));
    // Without a unique line or phrase, accept a spelling match only for a single inserted line.
    if (!targets.size && current.length === 1 && sameSpelling(old, current[0]))
      targets.add(current[0]);
    if (!targets.size && !keys.some((key) => owners.has(key))) {
      // Several paragraphs can disappear from the same push. Keep its last approval time.
      const comparison = `${old.head}:${old.base}`;
      if (old.reviewedAt > (unmatched.get(comparison) ?? ""))
        unmatched.set(comparison, old.reviewedAt);
      continue;
    }
    const [target] = targets;
    if (targets.size !== 1 || target.duplicate || old.duplicate) {
      if (old.reviewedAt > ambiguousSince) ambiguousSince = old.reviewedAt;
      continue;
    }
    const candidates = matches.get(target) ?? [];
    candidates.push(old);
    matches.set(target, candidates);
  }

  const result: Predecessor[] = [];
  // Newest first, so we can stop at the first push that didn't contain the candidate.
  const missing = [...unmatched].sort((a, b) => b[1].localeCompare(a[1]));
  for (const [target, candidates] of matches) {
    const latest = latestApproval(candidates);
    if (!latest || latest.reviewedAt <= ambiguousSince) continue;
    // A newer unmatched approval might be the real predecessor, e.g. a removed guard.
    // If Monday's paragraph was still present when we approved Tuesday's, they were
    // separate paragraphs. Only gap zero is stable enough to prove this across rebases.
    if (missing.length && latest.reviewedAt <= missing[0][1]) {
      // At other gaps we have no evidence that the two approvals were independent.
      if (!latest.comparisons) continue;
      const present = new Set(latest.comparisons.split(","));
      const conflict = missing.find(([comparison]) => !present.has(comparison));
      if (conflict && conflict[1] >= latest.reviewedAt) continue;
    }
    result.push({ hash: target.hash, before: latest.added });
  }
  return result;
}

/** Only use the newest approval if we can identify it unambiguously. */
function latestApproval(candidates: Approval[] | undefined) {
  if (!candidates?.length) return;
  const latest = candidates.reduce((a, b) => (a.reviewedAt > b.reviewedAt ? a : b));
  if (latest.duplicate) return;
  // Two matches from one push suggest a merge. Tied times don't establish approval order.
  if (
    candidates.some(
      (row) => row !== latest && (row.head === latest.head || row.reviewedAt === latest.reviewedAt),
    )
  )
    return;
  return latest;
}

/**
 * Index distinctive lines and phrases that survive a change in wrapping.
 *
 * Six consecutive words can identify a sentence even if every line changed.
 * I.e. "one row for each available option" still matches after a break before "each".
 * Index each phrase once per paragraph so repeating it there doesn't make it ambiguous.
 */
function anchors(row: Candidate) {
  const anchors = new Set(
    row.added
      .map((line) => line.trim())
      .filter((line) => line.length > 10 && /[\p{L}\p{N}]/u.test(line)),
  );
  if (isProse(row.added)) {
    const words =
      row.added
        .join(" ")
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? [];
    for (let end = 6; end <= words.length; end++) anchors.add(words.slice(end - 6, end).join(" "));
  }
  return anchors;
}

/** Permit a small typo on a single inserted line: up to a fifth of its length, at most eight edits. */
function sameSpelling(old: Candidate, current: Candidate) {
  if (old.added.length !== 1 || current.added.length !== 1) return false;
  const a = old.added[0].trimStart();
  const b = current.added[0].trimStart();
  const length = Math.min(a.length, b.length);
  return (
    length >= 10 &&
    Math.max(a.length, b.length) <= 500 &&
    !!diffChars(a, b, { maxEditLength: Math.min(8, Math.floor(length / 5)) })
  );
}
