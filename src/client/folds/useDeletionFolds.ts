import { useEffect, useMemo, useRef, useState } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewLine } from "../../shared/discussions/discussion";
import { deletionFolds, revealedDeletions, type FoldedRange } from "./deletionFolds";
import { installDeletionHover } from "./deletionHover";
import { useStableCallback } from "../ui/reactHooks";

/**
 * Which deletion folds are open, shared by the main reading pane and the frozen reference pane.
 *
 * Opening a fold changes Pierre's layout. Moving the cursor within one fold keeps the resolver
 * function the same, because a new one would make Pierre rebuild the rendered rows.
 */
export function useDeletionFolds(
  file: FileDiffMetadata,
  enabled: boolean,
  imports: readonly { start: number; end: number }[],
  near?: ReviewLine,
  reveal?: ReviewLine,
) {
  const [hovered, setHovered] = useState<{ path: string; id: string | undefined }>();
  const hover = useRef<{ root: ShadowRoot; path: string; cleanup: () => void } | undefined>(
    undefined,
  );
  const folds = useMemo(() => deletionFolds(file, imports), [file, file.hunks, imports]);
  const expanded = revealedDeletions(folds, near, reveal);
  if (hovered?.path === file.name && hovered.id) expanded.add(hovered.id);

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

  const change = useStableCallback((id: string | undefined) => {
    if ((hovered?.path === file.name ? hovered.id : undefined) === id) return;
    setHovered({ path: file.name, id });
  });

  const onRender = useStableCallback((node: HTMLElement, phase: "mount" | "update" | "unmount") => {
    const root = node.shadowRoot;
    if (
      hover.current &&
      (phase === "unmount" ||
        !enabled ||
        root !== hover.current.root ||
        file.name !== hover.current.path)
    ) {
      hover.current.cleanup();
      hover.current = undefined;
    }
    if (root && enabled && phase !== "unmount" && !hover.current)
      hover.current = { root, path: file.name, cleanup: installDeletionHover(root, change) };
  });

  useEffect(() => () => hover.current?.cleanup(), []);
  useEffect(() => {
    setHovered(undefined);
  }, [file, enabled]);
  return { resolve, onRender };
}
