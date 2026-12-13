import { useContext, useId, useMemo, useRef, useState } from "react";
import {
  VirtualizedFileDiff,
  type FileDiffContentsLoader,
  type FileDiffLoadedFiles,
  type FileDiffMetadata,
  type FileDiffOptions,
} from "@pierre/diffs";
import type { ReviewLine } from "../../shared/discussions/discussion";
import { DiffSurface } from "./DiffSurface";
import type { ReviewFile } from "./patches";
import { CollapseDeletedContext } from "../app/Settings";
import { useDeletionFolds } from "../folds/useDeletionFolds";
import { findDiffLine, revealDiffLine } from "./diffViewport";
import { importGroups, importGroupId } from "../folds/importFolds";
import { highlightMovedLines } from "./movedLines";
import { lineLocation } from "../navigation/navigation";
import { semanticDividerCSS } from "./DiffSurface";
import { useDiffVirtualizer } from "./useDiffVirtualizer";
import { useStableCallback } from "../ui/reactHooks";
import { useActivity } from "../resources/activity";
import { activityKeys } from "../resources/activityKeys";
import { ModalHeader } from "../ui/ModalHeader";
import { readLineAnchor } from "./lineAnchor";
import { textSelectionShortcuts } from "../app/shortcutDefinitions";
import { rowLineIndex } from "./diffViewport";
import { errorMessage } from "../../shared/errors";

export interface FrozenLocation {
  file: ReviewFile;
  location: ReviewLine;
  screenTop: number;
  expandedImports: Set<string>;
  showDeletions: boolean;
  showUnmodified: boolean;
  request: number;
}

interface FrozenDiffProps {
  frozen: FrozenLocation;
  contents?: FileDiffLoadedFiles;
  loadContents?: FileDiffContentsLoader;
  onClose: () => void;
}

/**
 * A second, read-only reading pane pinned to one line, with no progress, comments or global
 * shortcuts of its own.
 *
 * The prepared file and source cache are shared; scroll, folds and the frozen coordinate are local.
 */
export function FrozenDiff(props: FrozenDiffProps) {
  const frozen = props.frozen;
  const file = frozen.file;
  const collapseOld = useContext(CollapseDeletedContext);
  const [expanded, setExpanded] = useState(frozen.expandedImports);
  const [showUnmodified, setShowUnmodified] = useState(frozen.showUnmodified);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const loadActivityKey = useActivity({
    label: `Load frozen source · ${file.name}`,
    loading,
    error,
    retry: () => {
      setError("");
      setShowUnmodified(true);
    },
  });
  const copyActivityKey = activityKeys.copySelection(useId());
  const pending = useRef<{ location: ReviewLine; top: number } | undefined>({
    location: frozen.location,
    top: frozen.screenTop,
  });
  const container = useRef<HTMLElement | undefined>(undefined);
  const activeDiff = useRef(file.original);
  const { viewport, diffInstance, virtualizer, virtualMetrics, attachViewport } =
    useDiffVirtualizer(preserveScroll);
  const dividerCSS = useMemo(() => semanticDividerCSS(file), [file]);
  const fileImportGroups = importGroups(file, props.contents);
  const deletions = useDeletionFolds(
    file,
    collapseOld,
    fileImportGroups,
    frozen.showDeletions ? frozen.location : undefined,
    frozen.location,
  );
  const resolveFoldedRanges = useMemo<
    NonNullable<FileDiffOptions<undefined, undefined>["resolveFoldedRanges"]>
  >(
    () => (diff) => {
      const imports = importGroups(diff, props.contents).map((group) => ({
        id: importGroupId(group),
        start: group.start,
        end: group.end,
        label: `${group.changes} Import ${group.changes === 1 ? "change" : "changes"}`,
        expanded: group.keys.some((key) => expanded.has(key)),
        includeLeadingContext: group.leading,
      }));
      return deletions.resolve(diff, imports);
    },
    [file, props.contents, expanded, deletions.resolve],
  );
  const getLayoutAnchor = useStableCallback((diff: FileDiffMetadata) => {
    // Folding preserves the current reference position, not the original pin.
    const row = firstVisibleRow();
    const location = row && lineLocation(diff, rowLineIndex(row));
    return readLineAnchor(container.current?.shadowRoot, diff, location);
  });
  const onRender = useStableCallback<
    Parameters<NonNullable<FileDiffOptions<undefined, undefined>["onPostRender"]>>,
    void
  >((node, instance, phase) => {
    if (phase === "unmount") return;
    container.current = node;
    activeDiff.current = instance.fileDiff ?? file;
    if (instance instanceof VirtualizedFileDiff) diffInstance.current = instance;
    highlightMovedLines(node, file);
    syncFrozenLine(node);
    // Native hydration and virtualization restore their anchors after onPostRender.
    queueMicrotask(() => {
      if (node.isConnected) restoreScroll();
    });
  });
  const loadContents = useStableCallback(async () => {
    setLoading(true);
    try {
      // Use the original prepared file as the cache key, not a hydrated renderer copy.
      return await props.loadContents!(file);
    } catch (cause) {
      setError(errorMessage(cause));
      setShowUnmodified(false);
      throw cause;
    } finally {
      setLoading(false);
    }
  });

  /** Mark the pinned line's row, which stays readable even when it sits in a collapsed deletion. */
  function syncFrozenLine(node: HTMLElement) {
    for (const previous of node.shadowRoot?.querySelectorAll("[data-biff-pinned]") ?? [])
      previous.removeAttribute("data-biff-pinned");
    const row = findDiffLine(node.shadowRoot, activeDiff.current, frozen.location);
    row?.setAttribute("data-biff-pinned", "");
  }

  /**
   * Remember the first visible row and its position, so a resize keeps the reader where they
   * scrolled, not on the pin.
   */
  function preserveScroll() {
    if (pending.current || !viewport.current) return;
    const row = firstVisibleRow();
    const location = row && lineLocation(activeDiff.current, rowLineIndex(row));
    if (row && location) pending.current = { location, top: row.getBoundingClientRect().top };
  }

  /** Use the reader's top visible source row, independently of the main pane. */
  function firstVisibleRow() {
    const top = viewport.current?.getBoundingClientRect().top ?? 0;
    return Array.from(
      container.current?.shadowRoot?.querySelectorAll<HTMLElement>(
        "[data-content] > [data-line]",
      ) ?? [],
    ).find((entry) => entry.getBoundingClientRect().bottom > top);
  }

  /** Mount distant rows through Pierre, then align their actual wrapped bounds. */
  function restoreScroll() {
    const request = pending.current;
    const element = viewport.current;
    if (!request || !element) return;
    const row = findDiffLine(container.current?.shadowRoot, activeDiff.current, request.location);
    if (row) {
      const top = Math.max(element.getBoundingClientRect().top, request.top);
      element.scrollTop += row.getBoundingClientRect().top - top;
      pending.current = undefined;
    } else if (diffInstance.current) {
      revealDiffLine(
        diffInstance.current,
        virtualizer,
        request.location,
        request.top - element.getBoundingClientRect().top + virtualMetrics.lineHeight / 2,
      );
    }
  }

  /** Revisit the frozen coordinate after independently scrolling the reference. */
  function returnToPin() {
    if (!viewport.current) return;
    pending.current = {
      location: frozen.location,
      top: viewport.current.getBoundingClientRect().top + viewport.current.clientHeight / 2,
    };
    const group = importGroups(activeDiff.current, props.contents).find((entry) =>
      entry.keys.includes(`${frozen.location.side}:${frozen.location.line}`),
    );
    if (group && !group.keys.some((key) => expanded.has(key))) {
      setExpanded(new Set([...expanded, ...group.keys]));
      return;
    }
    if (frozen.showUnmodified && !showUnmodified) setShowUnmodified(true);
    restoreScroll();
  }

  /** Native import folds remain independently inspectable in the reference. */
  function toggleImport(id: string, open: boolean) {
    const group = importGroups(activeDiff.current, props.contents).find(
      (entry) => importGroupId(entry) === id,
    );
    if (!group) return;
    setExpanded((current) => {
      const next = new Set(current);
      for (const key of group.keys) {
        if (open) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  }

  /** Reference scroll buttons never move the main review cursor. */
  function scrollLines(direction: 1 | -1) {
    pending.current = undefined;
    viewport.current?.scrollBy({ top: direction * virtualMetrics.lineHeight, behavior: "instant" });
  }

  return (
    <aside className="frozen-diff" aria-label="Frozen diff" data-modal-scope>
      <div className="frozen-diff-heading">
        <ModalHeader
          title={
            <span
              className="frozen-diff-path"
              title={`${file.name}:${frozen.location.line} (${frozen.location.side === "LEFT" ? "old" : "new"} file)`}
            >
              Frozen · {file.name}:{frozen.location.line}
              {frozen.location.side === "LEFT" ? " (old)" : ""}
            </span>
          }
          closeLabel="Close frozen diff"
          activityKeys={[loadActivityKey, copyActivityKey]}
          onClose={props.onClose}
          shortcuts={[
            ...textSelectionShortcuts,
            { keys: "Escape", description: "Clear text selection, then close" },
          ]}
          actions={
            <>
              <button
                onClick={returnToPin}
                title="Return to frozen line"
                aria-label="Return to frozen line"
              >
                ↩
              </button>
              <button onClick={() => scrollLines(-1)} aria-label="Scroll frozen diff up">
                ↑
              </button>
              <button onClick={() => scrollLines(1)} aria-label="Scroll frozen diff down">
                ↓
              </button>
              <button
                onClick={() => {
                  if (showUnmodified) pending.current = undefined;
                  else preserveScroll();
                  setShowUnmodified((current) => !current);
                }}
                disabled={file.isPartial && !props.loadContents}
                aria-label="Show unmodified lines in frozen diff"
                aria-pressed={showUnmodified}
                title="Toggle unmodified lines in frozen diff"
              >
                Context
              </button>
            </>
          }
        />
      </div>
      <div
        ref={attachViewport}
        className="viewport"
        aria-label="Frozen diff reading surface"
        tabIndex={0}
        onWheel={() => {
          pending.current = undefined;
        }}
        onClick={(event) => {
          const origin = event.nativeEvent.composedPath()[0];
          const button =
            origin instanceof Element ? origin.closest<HTMLElement>("[data-fold-toggle]") : null;
          if (button) {
            toggleImport(
              button.dataset.foldToggle!,
              button.getAttribute("aria-expanded") !== "true",
            );
          }
        }}
      >
        <div className="surface">
          <DiffSurface
            file={file}
            contents={props.contents}
            copyActivityKey={copyActivityKey}
            virtualizer={virtualizer}
            metrics={virtualMetrics}
            options={{
              resolveFoldedRanges,
              getLayoutAnchor,
              expandUnchanged: showUnmodified,
              loadDiffFiles: props.loadContents ? loadContents : undefined,
              unsafeCSS: `${dividerCSS}\n[data-biff-pinned] { outline: 1px solid #b4b8ff; outline-offset: -1px; box-shadow: inset 3px 0 #b4b8ff; }`,
              onPostRender: onRender,
            }}
          />
        </div>
      </div>
    </aside>
  );
}
