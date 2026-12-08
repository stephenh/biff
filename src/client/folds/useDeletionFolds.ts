import { useMemo } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewLine } from "../../shared/discussions/discussion";
import { deletionFolds, revealedDeletions, type FoldedRange } from "./deletionFolds";

/**
 * Which deletion folds are open, shared by the main reading pane and the frozen reference pane.
 *
 * Only the keyboard opens them, through `near` and `reveal`; the pointer never does. Moving the
 * cursor within one fold keeps the resolver function the same, because a new one would make
 * Pierre rebuild the rendered rows.
 */
export function useDeletionFolds(
  file: FileDiffMetadata,
  enabled: boolean,
  imports: readonly { start: number; end: number }[],
  near?: ReviewLine,
  reveal?: ReviewLine,
) {
  const folds = useMemo(() => deletionFolds(file, imports), [file, file.hunks, imports]);
  const expanded = revealedDeletions(folds, near, reveal);

  // Moving inside the same block must not change Pierre's option identity and rebuild its rows.
  const expansionKey = JSON.stringify([...expanded].sort());
  const resolve = useMemo(() => {
    const open = new Set<string>(JSON.parse(expansionKey));
    return function resolve(
      diff: FileDiffMetadata,
      importRanges: readonly FoldedRange[],
    ): FoldedRange[] {
      const deletions = enabled
        ? deletionFolds(diff, importRanges).map((fold) => ({
            ...fold,
            expanded: open.has(fold.id),
          }))
        : [];
      return [...importRanges, ...deletions].sort((a, b) => a.start - b.start);
    };
  }, [enabled, expansionKey]);
  return { resolve };
}
