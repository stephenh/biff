import { useMemo, useState, type RefObject } from "react";
import type { FileDiffLoadedFiles, FileDiffMetadata } from "@pierre/diffs";
import type { ReviewLine } from "../../shared/discussions/discussion";
import { importGroupId, importGroups } from "./importFolds";

/**
 * Remember which import stanzas the reader expanded, per file, by stable source coordinates.
 *
 * Folds are keyed by "side:line", such as "RIGHT:3", rather than renderer rows, so they survive
 * source hydration. Groups come from the rendered metadata when it belongs to the open file.
 */
export function useImportFolds(
  file: FileDiffMetadata,
  /** Read at call time, because a source can arrive between renders. */
  contentsOf: (diff: FileDiffMetadata) => FileDiffLoadedFiles | undefined,
  /** The metadata Pierre rendered, which source hydration can replace. */
  activeDiff: RefObject<FileDiffMetadata>,
) {
  const [expandedImports, setExpandedImports] = useState<Map<string, Set<string>>>(new Map());
  const expanded = useMemo(
    () => expandedImports.get(file.name) ?? new Set<string>(),
    [expandedImports, file.name],
  );

  /** The keys the reader expanded in any file, such as a file navigation is about to open. */
  function expandedIn(path: string): Set<string> {
    return expandedImports.get(path) ?? new Set<string>();
  }

  /** Resolve visibility using the actual rendered metadata, including native source hydration. */
  function currentImportGroups() {
    return importGroups(
      activeDiff.current.name === file.name ? activeDiff.current : file,
      contentsOf(file),
    );
  }

  /** Control fold state using stable source coordinates, never renderer row attributes. */
  function setImportExpanded(id: string, open: boolean) {
    const group = currentImportGroups().find((entry) => importGroupId(entry) === id);
    if (!group) return;
    setExpandedImports((current) => {
      const next = new Map(current);
      const keys = new Set(current.get(file.name));
      for (const key of group.keys) {
        if (open) keys.add(key);
        else keys.delete(key);
      }
      next.set(file.name, keys);
      return next;
    });
  }

  /** Reveal a requested comment coordinate before trying to find its rendered line. */
  function revealImportLocation(location: ReviewLine): boolean {
    const group = currentImportGroups().find(
      (entry) =>
        entry.keys.includes(`${location.side}:${location.line}`) &&
        !entry.keys.some((key) => expanded.has(key)),
    );
    if (!group) return false;
    setImportExpanded(importGroupId(group), true);
    return true;
  }

  return { expanded, expandedIn, currentImportGroups, setImportExpanded, revealImportLocation };
}
