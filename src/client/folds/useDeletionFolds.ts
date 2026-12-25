import { useMemo } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewLine } from "../../shared/discussions/discussion";
import { deletionFolds, revealedDeletions, type FoldedRange } from "./deletionFolds";

/**
 * Which deletion folds are open, shared by the main reading pane and the frozen reference pane.
 *
 * `near` opens the folds around the cursor. The caller passes it while the `d` key, Shift+D or the
 * `d` touch control shows those folds. `reveal` opens only the fold that contains the cursor. I.e. a
 * click on a fold moves the cursor to its first deleted line, so that fold opens.
 *
 * The returned `folds` are all of the file's deletion folds, open or closed. `shown` is whether any
 * of them is open. Ignore both when `enabled` is false, because Biff then folds no deleted lines.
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
