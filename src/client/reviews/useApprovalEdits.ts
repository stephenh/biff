import { useMemo, useRef } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewRef } from "../../shared/reviews/reviews";
import type { ImportGroup } from "../../shared/diffs/importGroups";
import { currentChanges, type SeenHunk } from "../../shared/reviews/logicalHunkObservations";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { firstNonImportHunk, foldedImportAt } from "../folds/importFolds";
import { useResource } from "../resources/resource";
import { trpc } from "../resources/trpc";
import { approvalEdits, type ApprovalEdit } from "./approvalEdits";
import type { HunkProgress } from "./useLogicalHunks";

export type ComparisonSource = "approved" | "seen";
type InlineEdit = ApprovalEdit & { source: ComparisonSource };

interface HunkComparison {
  source: ComparisonSource;
  lines: InlineEdit[];
  firstAddition: number;
}

export interface InlineComparisons {
  icons: Map<number, ComparisonSource>;
  edits: Map<number, InlineEdit>;
}

/**
 * Load only the open file's predecessors. Never make rendering or navigation wait for them.
 *
 * The server matches hunk hashes to approved or previously seen text. `approvalEdits` compares it with
 * the displayed additions, so its character offsets include the current indentation.
 * Convert each hunk-relative line offset to a source line here. I.e. offset 2 in a hunk starting
 * at line 40 becomes key 42. `syncApprovalEditsInDOM` looks up that key whenever Pierre mounts
 * `data-line="42"`, even if the row was offscreen when the comparison arrived.
 *
 * Only versions missing from the current file contribute to the cache key. Reading or approving
 * the current hunk doesn't reload its neighbours. Reading an older version in another tab can.
 */
export function useApprovalEdits(
  review: ReviewRef | undefined,
  head: string | undefined,
  base: string,
  file: FileDiffMetadata,
  progress: HunkProgress,
  previousHunks: SeenHunk[],
  groups: ImportGroup[],
  expanded: ReadonlySet<string>,
): InlineComparisons | undefined {
  const path = file.name;
  const hunks = useMemo(
    () => progress.hunks.filter((hunk) => hunk.path === path),
    [progress.hunks, path],
  );
  const baseline = useMemo(() => {
    const present = new Set(hunks.map((hunk) => hunk.hash));
    const approvals = (progress.approvals ?? [])
      .filter((row) => row.path === path && !row.kind && !present.has(row.hash))
      .map((row) => `${row.hash}:${row.head}:${row.reviewedAt}`);
    const seen = previousHunks.filter((row) => !row.kind).map((row) => `${row.hash}:${row.seenAt}`);
    return approvals.concat(seen).join(",");
  }, [progress.approvals, hunks, path, previousHunks]);
  const cache = useRef(new Map<string, Map<string, HunkComparison>>());
  const key =
    review && head && baseline && hunks.length
      ? `${reviewAlias(review)}/predecessors/${head}/${base}/${encodeURIComponent(path)}/${baseline}`
      : undefined;
  const resource = useResource<Map<string, HunkComparison>>(
    key && review && head
      ? {
          key,
          label: `Compare earlier versions · ${path}`,
          load: async (signal) => {
            const cached = cache.current.get(key);
            if (cached) return cached;
            const matches = await trpc.review.approvedPredecessors.query(
              { review, path, head, base, includeSeen: true },
              { signal },
            );
            const comparisons = new Map<string, HunkComparison>();
            if (matches.length) {
              const changes = currentChanges(file);
              const byHash = new Map(hunks.map((hunk) => [hunk.hash, hunk]));
              for (const match of matches) {
                const hunk = byHash.get(match.hash);
                if (!hunk || hunk.duplicate) continue;
                const change = changes[hunk.hunkIndex];
                const lines = approvalEdits(match.before, change.added, path);
                // A match without any inline highlights doesn't get a gutter icon.
                if (!lines.length) continue;
                comparisons.set(hunk.hash, {
                  source: match.source,
                  lines: lines.map((line) => ({ ...line, source: match.source })),
                  firstAddition: hunk.start + change.deleted.length,
                });
              }
            }
            // Cache the last ten comparisons so reviewers can revisit files without another request.
            if (cache.current.size >= 10) cache.current.delete(cache.current.keys().next().value!);
            cache.current.set(key, comparisons);
            return comparisons;
          },
        }
      : null,
  );
  return useMemo(() => {
    if (!resource.data?.size) return;
    const visible: InlineComparisons = { icons: new Map(), edits: new Map() };
    for (const hunk of hunks) {
      const comparison = resource.data.get(hunk.hash);
      if (!comparison || progress.reviewed(hunk)) continue;
      const { source, lines, firstAddition } = comparison;
      for (const edit of lines) visible.edits.set(hunk.newLine + edit.offset, edit);

      // Follow n/p when the usual navigation stop is inside a folded import group.
      const row = foldedImportAt(groups, expanded, hunk.selected)
        ? firstNonImportHunk(file, groups, expanded, hunk.hunkIndex)?.index
        : hunk.selected;
      // If all additions are folded, omit the icon rather than marking a deletion or another hunk.
      if (row === undefined || row < firstAddition || row > hunk.end) continue;
      // I.e. if additions start at unified row 8 and row 8 is blank, row 9 maps to newLine + 1.
      visible.icons.set(hunk.newLine + (row - firstAddition), source);
    }
    return visible;
  }, [resource.data, hunks, progress.reviewed, file, groups, expanded]);
}
