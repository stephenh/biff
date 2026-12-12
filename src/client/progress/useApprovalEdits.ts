import { useMemo, useRef } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewRef } from "../../server/trpc/refs";
import { currentChanges } from "../../shared/progress/hunkHistory";
import { reviewAlias } from "../../shared/reviewAlias";
import { useResource } from "../resources/resource";
import { trpc } from "../resources/trpc";
import { approvalEdits, type ApprovalEdit } from "./approvalEdits";
import type { HunkProgress } from "./useHunkProgress";

/**
 * Load only the open file's predecessors. Never make rendering or navigation wait for them.
 *
 * The server matches hunk hashes to approved text. `approvalEdits` compares that text with
 * the displayed additions, so its character offsets include the current indentation.
 * Convert each hunk-relative line offset to a source line here. I.e. offset 2 in a hunk starting
 * at line 40 becomes key 42. `syncApprovalEditsInDOM` looks up that key whenever Pierre mounts
 * `data-line="42"`, even if the row was offscreen when the comparison arrived.
 *
 * Only approved hunks missing from the current file can be predecessors. Approving a current
 * hunk hides its marks without invalidating its neighbours. Approving an older version in
 * another tab changes the lookup key.
 */
export function useApprovalEdits(
  review: ReviewRef | undefined,
  head: string | undefined,
  base: string,
  file: FileDiffMetadata,
  progress: HunkProgress,
): Map<number, ApprovalEdit> | undefined {
  const path = file.name;
  const hunks = useMemo(
    () => progress.hunks.filter((hunk) => hunk.path === path),
    [progress.hunks, path],
  );
  const baseline = useMemo(() => {
    const present = new Set(hunks.map((hunk) => hunk.hash));
    return progress.approvals
      ?.filter((row) => row.path === path && !row.kind && !present.has(row.hash))
      .map((row) => `${row.hash}:${row.head}:${row.reviewedAt}`)
      .join(",");
  }, [progress.approvals, hunks, path]);
  const cache = useRef(new Map<string, Map<string, ApprovalEdit[]>>());
  const key =
    review && head && baseline && hunks.length
      ? `${reviewAlias(review)}/predecessors/${head}/${base}/${encodeURIComponent(path)}/${baseline}`
      : undefined;
  const resource = useResource<Map<string, ApprovalEdit[]>>(
    key && review && head
      ? {
          key,
          label: `Compare approvals · ${path}`,
          load: async (signal) => {
            const cached = cache.current.get(key);
            if (cached) return cached;
            const matches = await trpc.review.approvedPredecessors.query(
              { review, path, head, base },
              { signal },
            );
            const edits = new Map<string, ApprovalEdit[]>();
            if (matches.length) {
              const changes = currentChanges(file);
              const byHash = new Map(hunks.map((hunk) => [hunk.hash, hunk]));
              for (const match of matches) {
                const hunk = byHash.get(match.hash);
                if (!hunk || hunk.duplicate) continue;
                edits.set(hunk.hash, approvalEdits(match.before, changes[hunk.hunkIndex].added));
              }
            }
            // Cache the last ten comparisons so reviewers can revisit files without another request.
            if (cache.current.size >= 10) cache.current.delete(cache.current.keys().next().value!);
            cache.current.set(key, edits);
            return edits;
          },
        }
      : null,
  );
  return useMemo(() => {
    if (!resource.data?.size) return;
    const visible = new Map<number, ApprovalEdit>();
    for (const hunk of hunks) {
      const edits = resource.data.get(hunk.hash);
      if (!edits || progress.reviewed(hunk)) continue;
      for (const edit of edits) visible.set(hunk.newLine + edit.offset, edit);
    }
    return visible;
  }, [resource.data, hunks, progress.reviewed]);
}
