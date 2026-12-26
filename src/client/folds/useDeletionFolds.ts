import { useMemo } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewLine } from "../../shared/discussions/discussion";
import { deletionFolds, revealedDeletions, type FoldedRange } from "./deletionFolds";

/**
 * Which deletion folds are open, shared by the main reading pane and the frozen reference pane.
 *
 * `near` opens the folds around a line. The main pane passes its cursor while the reader shows
 * nearby deletions (see `RevealState`). `reveal` opens only the fold that contains a line. I.e. a
 * click on a fold moves the cursor to its first deleted line, so that fold opens. The reference pane
 * passes its frozen line for both, but passes `near` only if deletions showed at the freeze.
 *
 * `resolve` gives Pierre the file's import and deletion folds. `folds` lists every deletion fold,
 * open or closed, and `shown` is whether any is open. When `enabled` is false, Biff folds no deleted
 * lines, so `folds` is empty.
 */
export function useDeletionFolds(
  file: FileDiffMetadata,
  enabled: boolean,
  imports: readonly { start: number; end: number }[],
  near?: ReviewLine,
  reveal?: ReviewLine,
) {
  const folds = useMemo(
    () => (enabled ? deletionFolds(file, imports) : []),
    [enabled, file, file.hunks, imports],
  );
  const expanded = revealedDeletions(folds, near, reveal);

  // While the cursor moves within one fold, `resolve` must stay the same function. A new function
  // would make Pierre rebuild the rendered rows.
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
  return { resolve, folds, shown: expanded.size > 0 };
}
