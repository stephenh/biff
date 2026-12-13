import { useState } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import { reviewAlias } from "../../shared/reviewAlias";
import type { ReviewLine } from "../../shared/discussions/discussion";
import type { TestEntry } from "../../shared/symbols";
import { useResource } from "../resources/resource";
import { trpc } from "../resources/trpc";
import { matchScore, OutlinePicker } from "./SymbolPicker";
import type { ReviewSymbolSource } from "./useReviewSymbols";

/**
 * Load tests only while the picker is open, for the selected side of the current file.
 *
 * A deleted file only has a base. Even on the base, navigation uses the diff's current path.
 */
export function TestPicker(props: {
  source: ReviewSymbolSource;
  file: FileDiffMetadata;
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
  return (
    <OutlinePicker
      title="Find test"
      kind="test"
      activityKey={tests.activityKey}
      items={tests.data ?? []}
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

/** Keep source order until the reader searches. Match the title first, then the full suite path. */
function findTests(entries: TestEntry[], query: string): TestEntry[] {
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
