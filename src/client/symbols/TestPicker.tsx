import { useMemo, useState } from "react";
import type { ChangeContent, FileDiffMetadata } from "@pierre/diffs";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import type { ReviewLine } from "../../shared/discussions/discussion";
import type { RenderedHunk } from "../../shared/diffs/hunkIdentity";
import type { TestEntry } from "../../shared/symbols";
import { useResource } from "../resources/resource";
import { trpc } from "../resources/trpc";
import { ProgressRing } from "../ui/ProgressRing";
import { matchScore, OutlinePicker } from "./SymbolPicker";
import type { ReviewSymbolSource } from "./useReviewSymbols";

interface TestItem extends TestEntry {
  progress?: { reviewed: number; total: number };
}

/**
 * Load tests only while the picker is open, for the selected side of the current file.
 *
 * A deleted file only has a base. Even on the base, navigation uses the diff's current path.
 */
export function TestPicker(props: {
  source: ReviewSymbolSource;
  file: FileDiffMetadata;
  hunks?: RenderedHunk[];
  reviewed(hunk: RenderedHunk): boolean;
  onSelect(line: ReviewLine): void;
  onClose(): void;
}) {
  const { file, source } = props;
  const [side, setSide] = useState<ReviewLine["side"]>(file.type === "deleted" ? "LEFT" : "RIGHT");
  const path = file.name;
  const request = { ...source, file: { path, oldPath: file.prevName ?? path }, side };
  const tests = useResource({
    key: `${reviewAlias(source.review)}/tests/${JSON.stringify(request)}`,
    label: `Find tests · ${path}`,
    load: (signal) => trpc.review.tests.query(request, { signal }),
  });
  const outline = useMemo(
    () => testProgress(tests.data ?? [], file, side, props.hunks, props.reviewed),
    [tests.data, file, side, props.hunks, props.reviewed],
  );
  return (
    <OutlinePicker
      title="Find test"
      kind="test"
      activityKey={tests.activityKey}
      items={outline.items}
      Row={TestRow}
      summary={outline.summary}
      find={findTests}
      side={side}
      onSideChange={file.type === "deleted" || file.type === "new" ? undefined : setSide}
      empty={
        tests.loading
          ? "Finding tests…"
          : tests.error
            ? "Could not load tests. Open Activity to retry."
            : tests.data?.length
              ? "No matching tests or suites."
              : "No tests found in this file."
      }
      status={tests.loading ? "Loading" : tests.error ? "Tests unavailable" : undefined}
      onSelect={(entry) => props.onSelect({ path, side, line: entry.line })}
      onClose={props.onClose}
    />
  );
}

/**
 * Count the current file's reviewable hunks in each test and suite before filtering.
 *
 * Count overlaps directly, not by summing child counts. One edit can touch two sibling
 * tests, and a beforeEach edit can belong to the suite alone.
 */
function testProgress(
  entries: TestEntry[],
  file: FileDiffMetadata,
  side: ReviewLine["side"],
  hunks: RenderedHunk[] | undefined,
  reviewed: (hunk: RenderedHunk) => boolean,
): { items: TestItem[]; summary?: string } {
  // Single-commit views have no approvals. Don't show empty rings while approvals load either.
  if (!hunks?.length || !entries.length) return { items: entries };

  const ranges = hunkRanges(file, side, hunks, reviewed);

  // Entries and hunks follow source order. Skip earlier hunks but keep overlapping ones for nested tests.
  let first = 0;
  const items = entries.map((entry) => {
    while (first < ranges.length && ranges[first].end < entry.line) first++;
    let total = 0;
    let done = 0;
    for (let i = first; i < ranges.length; i++) {
      const range = ranges[i];
      if (range.start > entry.endLine + 1) break;
      // Python has no closing brace. Use indentation to tell whether a deleted
      // statement just past the new end of a test or class belonged to it.
      if (
        range.start > entry.endLine &&
        (entry.pythonIndent === undefined || range.indent <= entry.pythonIndent)
      )
        continue;
      total++;
      if (range.reviewed) done++;
    }
    return { ...entry, progress: total ? { reviewed: done, total } : undefined };
  });

  const changed = items.filter((item) => item.kind === "test" && item.progress);
  const complete = changed.filter((item) => item.progress?.reviewed === item.progress?.total);
  const summary = changed.length
    ? `${complete.length}/${changed.length} ${changed.length === 1 ? "test" : "tests"} reviewed`
    : undefined;
  return { items, summary };
}

/**
 * Locate each reviewable hunk on the selected side, only while the picker is open.
 *
 * A pure deletion on Head or insertion on Base occupies the gap between two lines.
 * I.e. a deletion after line 7 has start 8 and end 7 on Head. It counts inside
 * lines 5–10, but not in a test starting at line 8.
 */
function hunkRanges(
  file: FileDiffMetadata,
  side: ReviewLine["side"],
  hunks: RenderedHunk[],
  reviewed: (hunk: RenderedHunk) => boolean,
) {
  const base = side === "LEFT";
  // The viewer skips import-only edits, but hunkIndex still counts them.
  const changes = file.hunks.flatMap((section) => {
    // For an empty side of a zero-context @@ section, Git names the previous line.
    const emptySide = (base ? section.deletionCount : section.additionCount) === 0;
    return section.hunkContent
      .filter((part) => part.type === "change")
      .map((change) => ({ change, emptySide }));
  });
  return hunks.map((hunk) => {
    const { change, emptySide } = changes[hunk.hunkIndex];
    const start = (base ? hunk.oldLine : hunk.newLine) + (emptySide ? 1 : 0);
    const count = base ? change.deletions : change.additions;
    const indent = count ? 0 : gapIndent(file, change);
    return { start, end: start + count - 1, indent, reviewed: reviewed(hunk) };
  });
}

/** For a gap, read the first nonblank line on the side that still has the code. */
function gapIndent(file: FileDiffMetadata, change: ChangeContent) {
  const lines = change.additions ? file.additionLines : file.deletionLines;
  const offset = change.additions ? change.additionLineIndex : change.deletionLineIndex;
  const length = change.additions || change.deletions;
  for (let i = offset; i < offset + length; i++) {
    const indent = lines[i].search(/\S/);
    if (indent >= 0) return indent;
  }
  // Blank lines alone don't extend a Python block.
  return 0;
}

/** Show the full suite path when filtering has separated a test from its parent. */
function TestRow(props: { entry: TestItem; searching: boolean }) {
  const { entry, searching } = props;
  const depth = searching ? 0 : Math.min(entry.parents.length, 6);
  const progress = entry.progress;
  return (
    <>
      <span className="test-ring" style={{ marginInlineStart: `${depth}em` }}>
        {progress && (
          <ProgressRing
            label={`${progress.reviewed} of ${progress.total} ${progress.total === 1 ? "hunk" : "hunks"} reviewed`}
            fraction={progress.reviewed / progress.total}
          />
        )}
      </span>
      <span className="file-picker-name test-name">
        {entry.kind === "suite" ? <strong>{entry.name}</strong> : entry.name}
        {searching && entry.parents.length > 0 && (
          <span className="file-picker-path">{entry.parents.join(" › ")}</span>
        )}
      </span>
      <span className="symbol-kind">
        {entry.kind} · {entry.line}
      </span>
    </>
  );
}

/** Keep source order until the reader searches. Match the title first, then the full suite path. */
function findTests(entries: TestItem[], query: string): TestItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return entries;
  return entries
    .map((entry) => {
      const title = matchScore(entry.name.toLowerCase(), needle);
      const score =
        title >= 0 || !entry.parents.length
          ? title
          : matchScore([...entry.parents, entry.name].join(" ").toLowerCase(), needle);
      return { entry, score };
    })
    .filter((match) => match.score >= 0)
    .sort((a, b) => a.score - b.score)
    .map((match) => match.entry);
}
