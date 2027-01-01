import { useId, useMemo, useRef, useState } from "react";
import { FileDiff } from "@pierre/diffs/react";
import type { FileDiffMetadata, FileDiffOptions } from "@pierre/diffs";
import type { ReviewLine } from "../../shared/reviews/reviewThreads";
import { useResource, resourceLabel } from "../resources/resource";
import { useActivity } from "../resources/activity";
import { activityKeys } from "../resources/activityKeys";
import { ModalHeader } from "../ui/ModalHeader";
import { parsePatch } from "./patches";
import { closestHunkLine, lineLocation } from "../navigation/navigation";
import {
  compareToCurrent,
  groupHunkHistory,
  type HunkHistory,
  type HunkHistoryGroup,
} from "../../shared/reviews/logicalHunkObservations";
import { renderHunkTexts } from "../../shared/diffs/hunkText";
import { diffHighlightOptions } from "../../shared/preferences";
import { findDiffLine } from "./diffViewport";
import { useDiffTextSelection } from "./useDiffTextSelection";
import { useStableCallback } from "../ui/reactHooks";
import { textSelectionShortcuts } from "../app/shortcutDefinitions";
import type { ReviewRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { trpc } from "../resources/trpc";
import { rowLineIndex } from "./diffViewport";
import { diffTextCSS } from "./DiffSurface";

/** Show previously seen hunks without assigning ancestors to today's hunks. */
export function HistoricalDiff(props: {
  review: ReviewRef;
  comparisonQuery: string;
  path: string;
  location?: ReviewLine;
  /** The main pane's diff of the same file, which each historical version is diffed against. */
  current?: FileDiffMetadata;
  onSelectHunk(line: ReviewLine): void;
  onClose(): void;
}) {
  const review = props.review;
  const comparison = new URLSearchParams(props.comparisonQuery);
  const head = comparison.get("head");
  const historical = {
    path: props.path,
    ...(head ? { comparison: { head, base: comparison.get("base") ?? "" } } : {}),
  };
  const history = useResource<HunkHistory>({
    key: `${reviewAlias(review)}/historical?path=${encodeURIComponent(props.path)}&${props.comparisonQuery}`,
    label: resourceLabel("Load historical hunks", review),
    load: (signal) => trpc.review.historicalHunks.query({ review, ...historical }, { signal }),
  });
  const groups = useMemo(
    () => groupHunkHistory(history.data?.observations ?? []),
    [history.data?.observations],
  );
  const statusActivityKey = useActivity({
    label: "Load historical hunks",
    loading: history.loading,
    error: history.error,
    retry: history.refresh,
  });
  // Each group copies its own selection, so the header claims one copy key per group.
  const pane = useId();
  const copyActivityKeys = groups.map((_, index) => activityKeys.copySelection(`${pane}:${index}`));
  const nearest = groups.reduce((best, group, index) => {
    const line = props.location?.line ?? 1;
    const distance = Math.abs(line - Math.max(group.start, Math.min(line, group.end)));
    const previous = groups[best];
    return !previous ||
      distance < Math.abs(line - Math.max(previous.start, Math.min(line, previous.end)))
      ? index
      : best;
  }, 0);

  return (
    <aside
      className="frozen-diff historical-diff"
      aria-label="Historical diff"
      data-modal-scope
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          props.onClose();
        }
      }}
    >
      <ModalHeader
        title={`Historical · ${props.path}`}
        closeLabel="Close historical diff"
        activityKeys={[statusActivityKey, ...copyActivityKeys]}
        onClose={props.onClose}
        shortcuts={[
          ...textSelectionShortcuts,
          { keys: "Escape", description: "Clear text selection, then close" },
        ]}
      />
      {Boolean(history.data?.missing) && (
        <p className="historical-summary">Some older hunk text is unavailable.</p>
      )}
      <div
        className="historical-reading"
        role="complementary"
        aria-label="Historical hunks"
        tabIndex={0}
      >
        {groups.map((group, index) => (
          <HistoricalGroup
            key={index}
            group={group}
            index={index}
            copyActivityKey={copyActivityKeys[index]}
            path={props.path}
            current={props.current}
            location={index === nearest ? props.location : undefined}
            initial={index === nearest}
            onSelectHunk={props.onSelectHunk}
          />
        ))}
      </div>
    </aside>
  );
}

/** One group of nearby historical hunks, with its own choice of version. */
function HistoricalGroup(props: {
  group: HunkHistoryGroup;
  index: number;
  copyActivityKey: string;
  path: string;
  /** The main pane's diff of this file, or undefined when the current diff doesn't change it. */
  current?: FileDiffMetadata;
  location?: ReviewLine;
  initial: boolean;
  onSelectHunk(line: ReviewLine): void;
}) {
  const selection = useDiffTextSelection(props.copyActivityKey);
  const [selected, setSelected] = useState<number>();
  const positioned = useRef(false);
  const page = Math.min(
    selected ?? props.group.versions.length - 1,
    props.group.versions.length - 1,
  );
  const version = props.group.versions[page];
  const comparison = useMemo(
    () => props.current && compareToCurrent(props.path, version, props.current),
    [version, props.path, props.current],
  );
  // Without a matching current hunk, such as for removed code, show the old hunk as it was.
  const compared = comparison?.status === "compared" ? comparison : undefined;
  const parsed = useMemo(() => {
    try {
      const patch = compared?.patch ?? renderHunkTexts(props.path, version.hunks);
      return { file: parsePatch(patch)[0] };
    } catch (cause) {
      return { error: (cause as Error).message };
    }
  }, [compared, version, props.path]);
  const file = parsed.file;

  // A comparison's new side uses current line numbers, so the main pane's line pins it directly.
  const location =
    file &&
    closestHunkLine(
      file,
      props.location ??
        compared?.current ?? { path: props.path, line: props.group.start, side: "RIGHT" },
    );
  const onRender = useStableCallback<
    Parameters<NonNullable<FileDiffOptions<undefined, undefined>["onPostRender"]>>,
    void
  >((node, instance, phase) => {
    selection.onRender(node, instance, phase);
    if (phase === "unmount" || !file || !props.initial || !location) return;
    const row = findDiffLine(node.shadowRoot, file, location);
    row?.setAttribute("data-biff-pinned", "");
    if (!row || positioned.current) return;
    positioned.current = true;
    // Only opening the pane moves its scroll; paging a group keeps the reader in place.
    queueMicrotask(() => {
      const viewport = node.closest(".historical-reading");
      if (viewport && row.isConnected)
        viewport.scrollTop +=
          row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 40;
    });
  });

  return (
    <section aria-label={`Group ${props.index + 1}`} className="historical-group">
      <div className="historical-navigation">
        <span className="historical-group-title">Group {props.index + 1}</span>
        <div className="historical-versions">
          <button
            aria-label="Previous historical version"
            disabled={page === 0}
            onClick={() => setSelected(page - 1)}
          >
            ←
          </button>
          <span
            aria-label="Historical version"
            title={
              version.observedAt ? `Observed ${version.observedAt}` : "Observation time unavailable"
            }
          >
            {page + 1} / {props.group.versions.length}
          </span>
          <button
            aria-label="Next historical version"
            disabled={page === props.group.versions.length - 1}
            onClick={() => setSelected(page + 1)}
          >
            →
          </button>
        </div>
      </div>
      {parsed.error && <p className="historical-summary">{parsed.error}</p>}
      {!props.current && (
        <p className="historical-summary">
          The current diff doesn't change this file, so this is the old hunk as it was.
        </p>
      )}
      {comparison?.status === "unmatched" && (
        <p className="historical-summary">
          No current hunk matches this code. It was removed or rewritten.
        </p>
      )}
      {compared && !compared.changed && (
        <p className="historical-summary">This version matches the current code.</p>
      )}
      {file && (
        <div
          onClick={(event) => {
            if (window.getSelection()?.isCollapsed === false) return;
            const origin = event.nativeEvent.composedPath()[0];
            const row =
              origin instanceof Element ? origin.closest<HTMLElement>("[data-line-index]") : null;
            const line = row && lineLocation(file, rowLineIndex(row));
            if (!line) return;
            if (!compared) props.onSelectHunk(line);
            // A numbered comparison's new side is the current code, so its row is an exact line.
            // When comparing deletions, that line is on the main pane's old side. Old-side rows
            // and unnumbered comparisons select the start of the matched current hunk instead.
            else if (compared.numbered && line.side === "RIGHT")
              props.onSelectHunk({ ...line, side: compared.current.side });
            else props.onSelectHunk(compared.current);
          }}
        >
          <FileDiff
            fileDiff={file.original}
            options={{
              ...diffHighlightOptions,
              themeType: "dark",
              diffStyle: "unified",
              diffIndicators: "bars",
              disableLineNumbers: Boolean(compared && !compared.numbered),
              overflow: "wrap",
              disableFileHeader: true,
              hunkSeparators: "line-info",
              unsafeCSS: `${diffTextCSS}[data-biff-pinned] { outline: 1px solid #b4b8ff; outline-offset: -1px; box-shadow: inset 3px 0 #b4b8ff; }`,
              onPostRender: onRender,
            }}
          />
        </div>
      )}
      {selection.status}
    </section>
  );
}
