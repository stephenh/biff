import { diffChars } from "diff";
import { normalizeIndentation } from "../../shared/diffs/hunkIdentity";
import type { ComparisonHunk } from "./hunkStore";

interface Candidate extends ComparisonHunk {
  added: string[];
}

/**
 * Match one file's hunks to approved versions, never to merely seen ones.
 *
 * Each bucket replaces the same base text or inserts at the same gap. A new file's paragraphs
 * all insert at line zero, so we also need evidence that identifies a single paragraph.
 */
export function approvedPredecessors(rows: ComparisonHunk[], head: string) {
  const buckets = new Map<string, Candidate[]>();
  const skipped = new Set<number>();
  for (const row of rows) {
    // Skip an entire base position rather than falling through to an older, smaller approval.
    // 16,384 UTF-16 units cover roughly 200 lines of 80 ASCII characters. The marker means a missing final newline,
    // which isn't visible in an inline character comparison.
    if (row.diffText.length > 16_384 || row.diffText.includes("\n\\")) {
      skipped.add(row.oldLine);
      continue;
    }
    const lines = row.diffText.split("\n");
    const deleted = lines
      .filter((line) => line.startsWith("-"))
      .map((line) => normalizeIndentation(line.slice(1)));
    const added = lines.filter((line) => line.startsWith("+")).map((line) => line.slice(1));
    if (!added.length) continue;
    const key = JSON.stringify([row.oldLine, deleted]);
    const bucket = buckets.get(key) ?? [];
    bucket.push({ ...row, added });
    buckets.set(key, bucket);
  }

  const result: { hash: string; before: string[] }[] = [];
  for (const bucket of buckets.values()) {
    const current = bucket.filter((row) => row.head === head);
    const previous = bucket.filter((row) => row.head !== head);
    if (!previous.length || !current.length || skipped.has(bucket[0].oldLine)) continue;
    // A line identifies one current paragraph, or null if it appears in several.
    // I.e. two paragraphs ending with `return true;` can't use that line to tell them apart.
    const owners = new Map<string, Candidate | null>();
    for (const row of current) {
      for (const line of anchors(row)) owners.set(line, owners.has(line) ? null : row);
    }

    const matches = new Map<Candidate, Candidate[]>();
    let ambiguousSince = "";
    for (const old of previous) {
      const targets = new Set(
        anchors(old)
          .map((line) => owners.get(line))
          .filter((row) => !!row),
      );
      // With no unique anchor, only a lone hunk at this base position can still qualify.
      const target =
        targets.size === 1
          ? targets.values().next().value
          : current.length === 1
            ? current[0]
            : undefined;
      // A replacement has the original deleted lines as evidence. A lone insertion with
      // no surviving line needs a close spelling match, not just the same position.
      if (
        !target ||
        target.duplicate ||
        old.duplicate ||
        (!targets.size && !old.diffText.startsWith("-") && !sameSpelling(old, target))
      ) {
        // The newer approval might be the real predecessor. Never let a better spelling
        // match hide a change (such as a guard missing from both the oldest and newest edits).
        if (old.reviewedAt && old.reviewedAt > ambiguousSince) ambiguousSince = old.reviewedAt;
        continue;
      }
      const candidates = matches.get(target) ?? [];
      candidates.push(old);
      matches.set(target, candidates);
    }

    for (const [target, candidates] of matches) {
      candidates.sort((a, b) => b.reviewedAt!.localeCompare(a.reviewedAt!));
      const latest = candidates[0];
      // An unmatched approval on Tuesday rules out every Monday or tied candidate at this
      // base position. A Wednesday approval can still identify the paragraph.
      if (latest.reviewedAt! <= ambiguousSince) continue;
      // Two matches from one push suggest a merge. Tied times don't establish approval order.
      if (
        candidates.some(
          (row) =>
            row !== latest && (row.head === latest.head || row.reviewedAt === latest.reviewedAt),
        )
      )
        continue;
      result.push({ hash: target.hash, before: latest.added });
    }
  }
  return result;
}

/** Ignore short boilerplate and punctuation, even if it happens to be unique today. */
function anchors(row: Candidate) {
  return [
    ...new Set(
      row.added
        .map((line) => line.trim())
        .filter((line) => line.length > 10 && /[\p{L}\p{N}]/u.test(line)),
    ),
  ];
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
