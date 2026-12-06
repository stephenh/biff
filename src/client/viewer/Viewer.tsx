import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { matchesShortcut, registerShortcuts } from "../app/shortcuts";
import { prepareCommentAnchor } from "../discussions/commentOverlayStyle";
import {
  viewerKeyCommand,
  viewerShortcutList,
  type ViewerFeatures,
  type ViewerKeyCommand,
} from "../navigation/viewerKeyCommand";
import { parseInput } from "./patches";
import { groupFiles } from "../navigation/fileOrder";
import { VirtualizedFileDiff } from "@pierre/diffs";
import type { FileDiffContentsLoader, FileDiffMetadata, FileDiffOptions } from "@pierre/diffs";
import "../app/style.css";
import { useDeletionFolds } from "../folds/useDeletionFolds";
import { useDiffSources } from "./useDiffSources";
import { useImportFolds } from "../folds/useImportFolds";
import { installClickSelection } from "./clickSelection";
import { readLineAnchor } from "./lineAnchor";
import {
  hunkStarts,
  closestHunkLine,
  closestDiffLine,
  lineLocation,
  lineText,
  type CodeLocation,
} from "../navigation/navigation";
import {
  countNavigation,
  cursorRow,
  focusedHunk,
  followUpStep,
  initialNavigation,
  initialReviewStop,
  leaveFoldedImport,
  moveHunk,
  nextReadableRow,
  nextUnreviewed,
  openFile,
  openFollowUp,
  resumeAtFileStart,
  revealLine,
  selectRow,
  updateReveal,
  type ReviewStructure,
  type ViewerNavigation,
} from "../navigation/viewerNavigation";
import type { FileViewedState, ReviewLine } from "../../shared/types";
import {
  syncLineComments,
  type CommentSelection,
  type LineThread,
} from "../discussions/lineComments";
import { LineThreadPicker } from "../discussions/LineThreadPicker";
import { CollapseDeletedContext } from "../app/Settings";
import { FileRail } from "../navigation/FileRail";
import { prepareFileSlide, type FileSlide } from "./fileSlide";
import { highlightMovedLines } from "./movedLines";
import { semanticDividerCSS } from "./DiffSurface";
import { createSmoothScroll, type SmoothScroll } from "../ui/smoothScroll";
import { useStableCallback } from "../ui/reactHooks";
import {
  foldedImportAt,
  firstNonImportHunk,
  importGroups,
  importGroupId,
} from "../folds/importFolds";
import { useHunkProgress } from "../progress/useHunkProgress";
import { useReconciliation } from "../progress/useReconciliation";
import { isImportOnly, matchesHunk } from "../../shared/diffs/hunkIdentity";
import { SearchOverlay } from "../search/SearchOverlay";
import { FilePicker } from "../navigation/FilePicker";
import { FileSearch, useFileSearch } from "../search/FileSearch";
import { paintFileSearch, type FileSearchMatch } from "../search/fileSearchMatches";
import { useFollowUps } from "../progress/useFollowUps";
import { followUpKey, type FollowUp } from "../../shared/progress/followUps";
import { placeFollowUps } from "../progress/FollowUpList";
import { FollowUpList } from "../progress/FollowUpList";
import { fileReviewed, isAutoReviewedFile } from "../../shared/progress/hunkProgress";
import { ActivityScope, ActivityStatus } from "../resources/ActivityStatus";
import { ReviewProgress, ReviewProgressTarget } from "../progress/ReviewProgress";
import { ProgressRing } from "../ui/ProgressRing";
import { FileComments } from "../discussions/FileComments";
import { fileRouteNames, reviewFileRoute } from "../navigation/fileRoute";
import { inheritDiffTracking, measureFileTiming, recordFileTiming } from "./diffMetrics";
import { DiffSurface } from "./DiffSurface";
import { DiffPanes } from "./DiffPanes";
import { FrozenDiff, type FrozenLocation } from "./FrozenDiff";
import { useDiffVirtualizer } from "./useDiffVirtualizer";
import { findDiffLine, revealDiffLine } from "./diffViewport";
import { readReviewPosition, saveReviewPosition } from "../navigation/reviewPosition";
import { HistoricalDiff } from "./HistoricalDiff";
import { useHunkHistory } from "../progress/useHunkHistory";
import { useSinceReview } from "../pullRequests/useSinceReview";
import { useReviewSymbols, type ReviewSymbolSource } from "../symbols/useReviewSymbols";
import { SymbolPicker } from "../symbols/SymbolPicker";
import { SymbolNavigationContext } from "../symbols/useDiffSymbols";
import { symbolLookup } from "../symbols/diffSymbols";
import type { ReviewSymbol } from "../../shared/symbols";
import {
  useReviewNavigation,
  type ReviewNavigationTarget,
} from "../navigation/useReviewNavigation";
import type { ReviewRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { rowLineIndex } from "./diffViewport";

/** Review pages host Find in their source toolbar; standalone viewers keep it in the diff toolbar. */
export const SearchControlTarget = createContext<HTMLElement | null>(null);

export interface ViewerProps {
  symbolSource?: ReviewSymbolSource;
  /** The review whose progress, follow-ups, and comments this diff shows; absent for a plain diff. */
  review?: ReviewRef;
  /** Offer previously seen hunks, which only a review's full comparison can match. */
  historical?: boolean;
  progressHead?: string;
  reconciliation?: boolean;
  comparisonBase?: string;
  reviewStateReady?: boolean;
  /** Backend reviews already hide whitespace; only raw imports need filtering. */
  whitespaceHidden?: boolean;
  patch: string;
  source?: string;
  focus?: CodeLocation & { request: number };
  loadDiffFiles?: FileDiffContentsLoader;
  /** The review's comment threads; a plain diff has none. */
  comments?: ViewerComments;
}

/** A review's comment threads and what the viewer may do with them; the review owns every change. */
export interface ViewerComments {
  /** Threads anchored in this diff, which show in the gutter. */
  inlineThreads: LineThread[];
  /** Every thread for file comments, including outdated ones, without reattaching their coordinates. */
  threads: LineThread[];
  /** The open thread, which file comments hosts inside its dialog. */
  content?: ReactNode;
  activeId?: string;
  /** Activity scopes of the resources that own the threads, so their failures show in file comments. */
  scopes?: string[];
  onRead?: (thread: LineThread) => void;
  /** Save a thread's resolution in the background; the owner shows the change immediately. */
  onResolve?: (thread: LineThread, resolved: boolean, complete?: boolean) => void;
  /** Open a line's threads or composer; without it, the viewer offers no comment controls. */
  onOpen?: (selection: CommentSelection) => void;
  onOpenFollowUpThread?: (id: string) => void;
  /** False while threads load, so opening a thread follow-up asks the reader to try again. */
  followUpThreadsReady?: boolean;
}

/**
 * Show an inline diff with full-size code and collapsible deleted blocks.
 *
 * Patch parsing stays local to the browser.
 */
export function Viewer(props: ViewerProps) {
  const searchControlTarget = useContext(SearchControlTarget);
  const reviewProgressTarget = useContext(ReviewProgressTarget);
  const alias = props.review && reviewAlias(props.review);
  const [entries] = useState(() =>
    groupFiles(parseInput(props.patch, props.whitespaceHidden, props.source ?? "Imported patch")),
  );
  const files = useMemo(() => entries.map((entry) => entry.file), [entries]);
  const routeNames = useMemo(() => fileRouteNames(files), [files]);
  const initialRoute = useRef(reviewFileRoute(window.location.pathname));
  const initialSearch = useRef(window.location.search);
  const navigation = useReviewNavigation({
    base: initialRoute.current?.base,
    search: initialSearch.current,
    files,
    routeNames,
    onNavigate: restoreNavigation,
  });
  const searchOrigin = useRef<ReviewNavigationTarget | undefined>(undefined);
  const followUps = useFollowUps(props.review);
  const [followUpsOpen, setFollowUpsOpen] = useState(false);
  const initialFollowUp = useRef(false);
  const initialReviewSelection = useRef(false);
  const [nav, setNav] = useState(() =>
    initialNavigation(Math.max(0, routeNames.indexOf(initialRoute.current?.file ?? ""))),
  );
  // Transitions read the latest navigation, so several updates in one handler build on each other.
  // Callbacks that run between renders, such as a slow source request, also see the latest move.
  const latestNav = useRef(nav);
  const positionScope = initialRoute.current
    ? `${initialRoute.current.base}${initialSearch.current}`
    : undefined;
  const [restoredLine] = useState(
    () =>
      navigation.initialTarget?.line ??
      readReviewPosition(
        positionScope,
        initialRoute.current?.file === undefined ? undefined : files[nav.fileIndex]?.name,
      ),
  );
  const index = nav.fileIndex;
  const reveal = nav.reveal;
  const reconciliation = useReconciliation(
    props.reconciliation ? props.review : undefined,
    props.progressHead,
    props.comparisonBase ?? null,
    files[index]?.name ?? "",
  );
  const progress = useHunkProgress(files, props.review, props.progressHead);
  const collapseOld = useContext(CollapseDeletedContext);
  const [frozen, setFrozen] = useState<FrozenLocation>();
  const [historical, setHistorical] = useState<{
    path: string;
    location?: ReviewLine;
    request: number;
  }>();
  const history = useHunkHistory(
    props.historical ? props.review : undefined,
    props.progressHead,
    props.comparisonBase ?? "",
    reconciliation.complete,
  );
  const sinceReview = useSinceReview(
    props.review,
    props.progressHead,
    props.comparisonBase,
    reconciliation.complete,
  );
  const historicalHunks = sinceReview.hunks;
  const unmodifiedPress = useRef(false);
  const pendingLayoutRender = useRef(false);
  const deletionPress = useRef(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [symbolsPainted, setSymbolsPainted] = useState(false);
  const symbols = useReviewSymbols(props.symbolSource, files, symbolsPainted);
  const [symbolPicker, setSymbolPicker] = useState<{
    candidates?: ReviewSymbol[];
    origin?: CodeLocation;
  }>();
  const lookup = useMemo(() => symbolLookup(symbols.index.symbols), [symbols.index.symbols]);
  const navigateSymbol = useStableCallback((candidates: ReviewSymbol[], origin: ReviewSymbol) => {
    if (candidates.length === 1) goToSymbol(candidates[0], origin);
    else setSymbolPicker({ candidates, origin });
  });
  const symbolNavigation = useMemo(
    () => ({ lookup, navigate: navigateSymbol }),
    [lookup, navigateSymbol],
  );
  const [fileCommentsOpen, setFileCommentsOpen] = useState(false);
  const [lineThreadPicker, setLineThreadPicker] = useState<CommentSelection>();
  const [searchQuery, setSearchQuery] = useState("");
  const [searchSelection, setSearchSelection] = useState<string>();
  const { viewport, virtualizer, diffInstance, attachViewport, virtualMetrics } =
    useDiffVirtualizer(() => {
      if (!pendingScroll.current && !openAtFileStart.current && renderedFile.current === file) {
        // Resizing may replace the mounted window. Keep the latest navigation
        // intent, rather than reviving a row selected before the last keypress.
        focusRequest.current ??= cursorLocation(activeDiff.current);
        pendingScroll.current = true;
      }
    });
  const stage = useRef<HTMLDivElement>(null);
  const fileSlide = useRef<{ file: (typeof files)[number]; slide: FileSlide } | undefined>(
    undefined,
  );
  const focusRequest = useRef<ReviewLine | undefined>(undefined);
  const pendingScroll = useRef(true);
  const openAtFileStart = useRef(true);
  const file = files[index];
  // Readiness includes waits for source/progress, but not the review API request or patch parsing.
  const fileTiming = useRef({ file, started: performance.now(), finished: false });
  const filePaintFrame = useRef<number | undefined>(undefined);
  if (fileTiming.current.file !== file)
    fileTiming.current = { file, started: performance.now(), finished: false };
  const fileSearch = useFileSearch(file, diffContainer);
  const fileSearchOpen = fileSearch.open;
  const comments = props.comments;
  const commentThreads = comments?.threads ?? [];
  const unreadThreadsByFile = useMemo(
    () =>
      Object.fromEntries(
        files.map((entry) => [
          entry.name,
          commentThreads.filter(
            (thread) =>
              (thread.unreadCount ?? 0) > 0 &&
              (thread.location.path === entry.name || thread.location.path === entry.prevName),
          ).length,
        ]),
      ),
    [files, commentThreads],
  );
  const unresolvedThreads = commentThreads.filter((thread) => !thread.resolved);
  const fileThreadCount = unresolvedThreads.filter(
    (thread) => thread.location.path === file.name || thread.location.path === file.prevName,
  ).length;
  const reviewThreadCount = unresolvedThreads.length;

  const lastScrolledFile = useRef<typeof file | null>(null);
  const scrolling = useRef<SmoothScroll | undefined>(undefined);
  const rememberScrollHeight = useResizeAnchor(viewport, {
    // A pending navigation positions the code itself; before the first scroll there is nothing to keep.
    canAnchor: () => Boolean(lastScrolledFile.current) && !pendingScroll.current,
    cancelScroll: () => scrolling.current?.cancel(),
  });
  const followLine = useRef(false);
  const activeDiff = useRef(file);
  const renderedFile = useRef<FileDiffMetadata | null>(null);
  const preparedFile = useRef<FileDiffMetadata | null>(null);
  const sources = useDiffSources({
    load: props.loadDiffFiles,
    files,
    file,
    index,
    navigationSeq: () => latestNav.current.seq,
    onSourceUpgrade: preserveSourceLocation,
  });
  const needsImportSource = sources.needsImportSource;
  const folds = useImportFolds(file, sources.contentsOf, activeDiff);
  const expanded = folds.expanded;
  const currentHunk = progress.hunks.find(
    (hunk) => hunk.fileIndex === index && hunk.hunkIndex === nav.hunkIndex,
  );
  const historicalHunkCount = (history.data?.hunks ?? []).filter(
    (unit) => unit.path === file.name && !unit.present,
  ).length;
  const fileImportGroups = importGroups(file, sources.contentsOf(file));
  const selectedLocation = cursorLocation(file);
  const deletions = useDeletionFolds(
    file,
    collapseOld,
    fileImportGroups,
    reveal.deletions || reveal.deletionPeek ? selectedLocation : undefined,
    selectedLocation,
  );
  const reviewableHunks = useMemo(() => {
    const groups = files.map((entry) => importGroups(entry, sources.contentsOf(entry)));
    return progress.hunks.filter(
      (hunk) => !isAutoReviewedFile(hunk.path) && !isImportOnly(hunk, groups[hunk.fileIndex]),
    );
  }, [files, progress.hunks, sources.version]);
  const fileHunks = reviewableHunks.filter((hunk) => hunk.fileIndex === index);
  const reviewedHunkCount = fileHunks.filter(progress.reviewed).length;
  const totalReviewedHunks = reviewableHunks.filter(progress.reviewed).length;
  const fileHunkProgress = useMemo(() => {
    const counts = files.map(() => ({ reviewed: 0, total: 0 }));
    for (const hunk of reviewableHunks) {
      counts[hunk.fileIndex].total++;
      if (progress.reviewed(hunk)) counts[hunk.fileIndex].reviewed++;
    }
    return counts;
  }, [files, reviewableHunks, progress.reviewed]);
  const followUpTargets = useMemo(
    () => placeFollowUps(followUps.items, progress.hunks, files),
    [followUps.items, progress.hunks, files],
  );
  const followUpIndex = followUpTargets.findIndex(
    (target) => followUpKey(target.item) === nav.followUp,
  );
  const structure: ReviewStructure = {
    files,
    hunks: progress.hunks,
    progressReady: Boolean(props.review) && progress.ready,
    reviewed: progress.reviewed,
    importGroups: (fileIndex) =>
      importGroups(files[fileIndex], sources.contentsOf(files[fileIndex])),
    openImportGroups: folds.currentImportGroups,
    expandedImports: folds.expandedIn,
    followUps: followUpTargets,
  };
  // Cursor movement must not reclassify every file in a large review.
  const reviewedFiles = useMemo<Record<string, FileViewedState>>(
    () =>
      props.review
        ? Object.fromEntries(
            files.map((entry, fileIndex) => [
              entry.name,
              isFileReviewed(fileIndex) ? "VIEWED" : "UNVIEWED",
            ]),
          )
        : {},
    [files, index, sources.version, progress.hunks, progress.metadata, progress.reviewed, alias],
  );
  const reviewedFileCount = files.filter((entry) => reviewedFiles[entry.name] === "VIEWED").length;
  const dividerCSS = useMemo(() => semanticDividerCSS(file), [file]);
  const reviewedCSS = useMemo(() => {
    const rules: string[] = [];
    for (const hunk of progress.hunks.filter(
      (entry) => entry.fileIndex === index && progress.reviewed(entry),
    )) {
      // Source line numbers remain stable when Pierre hydrates omitted context.
      for (let row = hunk.start; row <= hunk.end; row++) {
        const location = lineLocation(file, row);
        if (location)
          rules.push(
            `[data-line="${location.line}"][data-line-type="change-${location.side === "LEFT" ? "deletion" : "addition"}"]`,
          );
      }
    }
    const accents: string[] = [];
    for (const hunk of progress.hunks.filter(
      (entry) =>
        entry.fileIndex === index &&
        historicalHunks.some(
          (unit) => unit.present && unit.sinceReview === "new" && matchesHunk(unit, entry),
        ),
    )) {
      for (let row = hunk.start; row <= hunk.end; row++) {
        const location = lineLocation(file, row);
        if (location)
          accents.push(
            `[data-column-number="${location.line}"][data-line-type="change-${location.side === "LEFT" ? "deletion" : "addition"}"]`,
          );
      }
    }
    return `${rules.length ? `${rules.join(",")} { box-shadow: inset -4px 0 #6caa87; opacity: .58; }` : ""}\n${accents.length ? `${accents.join(",")} { box-shadow: inset 3px 0 #c599e8; }` : ""}`;
  }, [progress.hunks, progress.reviewed, index, file, historicalHunks]);
  // Approving and rendering need only this browser's approvals, hunks, and import source. The server's
  // classification job feeds background totals and GitHub's Viewed checkbox, so the file never waits for it.
  const sourceReady =
    !reconciliation.stale &&
    props.reviewStateReady !== false &&
    (!needsImportSource ||
      sources.contentsOf(file) !== undefined ||
      (!props.reconciliation && sources.failed(file))) &&
    (!props.review || progress.ready || (!props.reconciliation && Boolean(progress.error)));
  const finishRender = useStableCallback(() => {
    scrollToHunk();
    finishImportPreparation();
  });
  // Pierre treats changed callback identities as option changes, which would rebuild rows on cursor movement.
  const onDiffTiming = useMemo<NonNullable<FileDiffOptions<undefined, undefined>["onDiffTiming"]>>(
    () => (timing) => {
      // Pierre's patch reports the @@ section as `hunk` and the run inside it as `block`.
      // Store them as Biff names them: `section` and `hunk`.
      const { hunk: section, block: hunk, ...rest } = timing;
      recordFileTiming(file, {
        ...rest,
        ...(section === undefined ? {} : { section }),
        ...(hunk === undefined ? {} : { hunk }),
      });
    },
    [file],
  );
  const resolveFoldedRanges = useMemo<
    NonNullable<FileDiffOptions<undefined, undefined>["resolveFoldedRanges"]>
  >(
    () => (diff) => {
      inheritDiffTracking(file, diff);
      const definitions = importGroups(diff, sources.contentsOf(file));
      const imports = definitions.map((group) => {
        const count = (comments?.inlineThreads ?? []).filter(
          (thread) =>
            (thread.location.path === diff.name || thread.location.path === diff.prevName) &&
            group.keys.includes(`${thread.location.side}:${thread.location.line}`),
        ).length;
        return {
          id: importGroupId(group),
          start: group.start,
          end: group.end,
          label: `${group.changes} Import ${group.changes === 1 ? "change" : "changes"}${count ? ` · ${count} ${count === 1 ? "thread" : "threads"}` : ""}`,
          expanded: group.keys.some((key) => expanded.has(key)),
          includeLeadingContext: group.leading,
        };
      });
      return deletions.resolve(diff, imports);
    },
    [file, sources.contentsOf(file), expanded, comments?.inlineThreads, deletions.resolve],
  );
  const getLayoutAnchor = useStableCallback((diff: FileDiffMetadata) => {
    // Selection may already name the next row while the old fold layout is mounted.
    // Preserve that row, not whichever row Pierre happens to find near the center.
    // The spring targets the old layout. Retry navigation after Pierre restores
    // its anchor, even if the new cursor is already painted outside the viewport.
    if (scrolling.current?.cancel() === "navigation") pendingScroll.current = true;
    const location = focusRequest.current ?? cursorLocation(diff);
    return readLineAnchor(diffRoot(), diff, location);
  });
  const onRender = useStableCallback<
    Parameters<NonNullable<FileDiffOptions<undefined, undefined>["onPostRender"]>>,
    void
  >((node, instance, phase) => {
    deletions.onRender(node, phase);
    if (phase !== "unmount") {
      const started = performance.now();
      renderedFile.current = file;
      activeDiff.current = instance.fileDiff ?? file;
      pendingLayoutRender.current = false;
      if (instance instanceof VirtualizedFileDiff) diffInstance.current = instance;
      inheritDiffTracking(file, activeDiff.current);
      syncReviewedStyle(node);
      measureFileTiming(file, "moved-line markers", () => highlightMovedLines(node, file));
      measureFileTiming(file, "comment markers", () =>
        syncLineComments(
          node,
          file,
          comments?.inlineThreads ?? [],
          comments?.onOpen ? openLineComments : undefined,
        ),
      );
      measureFileTiming(file, "search painting", () => paintFileSearch(node, fileSearch.query));
      // Pierre restores its scroll anchor after onPostRender. Reveal only after
      // that pass, or its old anchor would undo an offscreen navigation target.
      const rendered = file;
      queueMicrotask(() => {
        if (!node.isConnected || renderedFile.current !== rendered) return;
        // A cursor remap can commit before this microtask; use its latest position.
        finishRender();
      });
      recordFileTiming(file, {
        phase: "DOM post-processing",
        durationMs: performance.now() - started,
        pass: phase,
      });
      recordFileTiming(file, {
        phase: "mounted source rows",
        durationMs: 0,
        lines: node.shadowRoot?.querySelectorAll("[data-content] > [data-line]").length ?? 0,
      });
    }
  });
  const loadDiffContents = useStableCallback(loadContext);
  const loadSearchContents = useStableCallback(sources.fetchSource);

  useLayoutEffect(() => {
    // Seed the source request before the first rendered row can overwrite the saved cursor.
    if (restoredLine && !props.focus) goToCode(restoredLine);
  }, []);

  useEffect(
    () => () => {
      if (filePaintFrame.current !== undefined) cancelAnimationFrame(filePaintFrame.current);
    },
    [],
  );

  useLayoutEffect(() => {
    const container = diffContainer();
    if (container) syncReviewedStyle(container);
  }, [reviewedCSS, followUps.items, file]);

  /** Include layout-effect updates as well as the renderer's post-processing callback. */
  function syncReviewedStyle(container: HTMLElement) {
    measureFileTiming(file, "review and follow-up markers", () => updateReviewedStyle(container));
  }

  /** Progress only changes paint; keep it out of Pierre's options to avoid rebuilding rows mid-scroll. */
  function updateReviewedStyle(container: HTMLElement) {
    const root = container.shadowRoot;
    if (!root) return;
    let style = root.querySelector<HTMLStyleElement>("[data-reviewed-style]");
    if (!style) {
      style = document.createElement("style");
      style.dataset.reviewedStyle = "";
      root.append(style);
    }
    if (style.textContent !== reviewedCSS) style.textContent = reviewedCSS;
    root.querySelectorAll("[data-follow-up-hunk]").forEach((marker) => marker.remove());
    const flaggedLines = new Set<string>();
    for (const hunk of progress.hunks.filter(
      (entry) => entry.fileIndex === index && followUps.hasHunk(entry),
    )) {
      // Source coordinates keep every changed row flagged after context expansion.
      for (let row = hunk.start; row <= hunk.end; row++) {
        const location = lineLocation(file, row);
        if (location)
          flaggedLines.add(
            `change-${location.side === "LEFT" ? "deletion" : "addition"}:${location.line}`,
          );
      }
    }
    for (const gutter of root.querySelectorAll<HTMLElement>("[data-gutter] > [data-line-index]")) {
      if (!flaggedLines.has(`${gutter.dataset.lineType}:${gutter.dataset.columnNumber}`)) continue;
      gutter.style.position = "relative";
      const marker = document.createElement("span");
      marker.dataset.followUpHunk = "";
      marker.textContent = "!";
      marker.title = "Follow-up hunk";
      marker.setAttribute("aria-label", "Follow-up hunk");
      marker.style.cssText =
        "position:absolute;right:1px;top:50%;transform:translateY(-50%);color:#f0c77a;font-weight:800;pointer-events:none";
      gutter.append(marker);
    }
  }

  useEffect(() => {
    // Search previews must not replace the origin entry's file URL.
    if (!searchOpen) navigation.syncFile(file.name);
  }, [file, routeNames, searchOpen]);

  useEffect(() => () => fileSlide.current?.slide.cancel(), []);
  useEffect(() => () => scrolling.current?.destroy(), []);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(0), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  /** Reveal only a rendered, classified pane; slow or failed source lookups cannot flash raw imports. */
  function finishImportPreparation() {
    if (!sourceReady || renderedFile.current !== file || pendingScroll.current) return;
    if (!fileTiming.current.finished && fileTiming.current.file === file) {
      fileTiming.current.finished = true;
      recordFileTiming(file, {
        phase: "file ready latency (inclusive)",
        durationMs: performance.now() - fileTiming.current.started,
      });
      const timing = fileTiming.current;
      if (filePaintFrame.current !== undefined) cancelAnimationFrame(filePaintFrame.current);
      // Two frames give the browser a paint opportunity without forcing another layout read.
      filePaintFrame.current = requestAnimationFrame(() => {
        if (fileTiming.current !== timing) return;
        filePaintFrame.current = requestAnimationFrame(() => {
          filePaintFrame.current = undefined;
          if (fileTiming.current === timing)
            recordFileTiming(file, {
              phase: "file switch to paint opportunity (inclusive)",
              durationMs: performance.now() - timing.started,
            });
          if (props.symbolSource) setSymbolsPainted(true);
        });
      });
    }
    preparedFile.current = file;
    stage.current?.removeAttribute("data-imports-pending");
    stage.current?.setAttribute("aria-busy", "false");
    if (viewport.current) {
      viewport.current.inert = false;
      viewport.current.removeAttribute("aria-hidden");
    }
    if (fileSlide.current?.file === file)
      measureFileTiming(file, "file slide animation setup", () => fileSlide.current!.slide.play());
  }

  /** Hunk navigation skips folded import stanzas instead of stopping inside them. */
  function moveToHunk(direction: 1 | -1) {
    navigateTo(moveHunk(latestNav.current, structure, direction));
  }

  /** Space previews completion and advances without waiting for persistence. */
  function completeHunk(matching = false) {
    if (!currentHunk || !progress.ready || !sourceReady) return;
    if (isImportOnly(currentHunk, fileImportGroups)) {
      navigateTo(nextUnreviewed(latestNav.current, structure, 1));
      return;
    }
    if (matching) {
      const completed = progress.saveMatching(currentHunk);
      if (completed.length) navigateTo(nextUnreviewed(latestNav.current, structure, 1, completed));
    } else if (progress.save(currentHunk, true))
      navigateTo(nextUnreviewed(latestNav.current, structure, 1, [currentHunk]));
  }

  /** Flagging also completes the hunk on the server, so advance past it now; clearing a flag leaves completion alone. */
  function followUpHunk() {
    if (!currentHunk || !props.progressHead || !followUps.ready || !progress.ready || !sourceReady)
      return;
    if (isImportOnly(currentHunk, fileImportGroups)) return;
    const enabled = !followUps.hasHunk(currentHunk);
    followUps.hunk(currentHunk, props.progressHead, enabled);
    if (enabled) navigateTo(nextUnreviewed(latestNav.current, structure, 1, [currentHunk]));
  }

  /** Open thread discussions even when their original diff coordinates are now outdated. */
  function showFollowUp(item: FollowUp) {
    setFollowUpsOpen(false);
    const current = latestNav.current;
    const next = openFollowUp(current, structure, item);
    // `openFollowUp` counts a navigation only when it moves to the follow-up's hunk.
    if (next.seq !== current.seq) navigateTo(next);
    else update(() => next);
    if (item.type !== "thread") return;
    if (comments?.followUpThreadsReady === false) {
      setError("Discussion is still loading. Try this follow-up again.");
      return;
    }
    if (comments?.onOpenFollowUpThread) comments.onOpenFollowUpThread(item.id);
    else setError("Open this thread from the discussion panel.");
  }

  /** Follow-up traversal wraps across the entire review in file/line order. */
  function moveFollowUp(direction: 1 | -1) {
    const target = followUpStep(latestNav.current, structure, direction);
    if (target) showFollowUp(target.item);
  }

  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("followUp");
    if (
      !requested ||
      restoredLine ||
      initialFollowUp.current ||
      !followUps.ready ||
      !progress.ready ||
      comments?.followUpThreadsReady === false ||
      !followUpTargets.length
    )
      return;
    const target =
      requested === "first"
        ? followUpTargets[0]
        : followUpTargets.find((entry) => followUpKey(entry.item) === requested);
    // A retained followUp query must not steal selection from an explicit file URL on reload.
    if (initialRoute.current?.file !== undefined && target?.fileIndex !== index) return;
    if (target) {
      initialFollowUp.current = true;
      showFollowUp(target.item);
    }
  }, [followUps.ready, followUps.items, progress.ready, comments?.followUpThreadsReady]);

  /** Capture before changing files; finish interrupted movement before the next slide. */
  function slideToFile(fileIndex: number) {
    if (fileIndex === index || !stage.current || !viewport.current) return;
    fileSlide.current?.slide.cancel();
    fileSlide.current = undefined;
    if (preparedFile.current !== file) return;
    const target = files[fileIndex];
    const slide = measureFileTiming(file, "file transition preparation", () =>
      prepareFileSlide(viewport.current!, fileIndex > index ? 1 : -1, (phase, durationMs) =>
        recordFileTiming(target, { phase, durationMs }),
      ),
    );
    if (slide) fileSlide.current = { file: files[fileIndex], slide };
  }

  /** Context expansion can unmount the selected row; reveal its source coordinate after rendering. */
  function anchorUnmodified() {
    scrolling.current?.cancel();
    const lineIndex = cursorLineIndex();
    // An import-only file has no visible cursor. Expanding context must not turn
    // its folded first hunk into an explicit request to reveal imports.
    if (
      lineIndex === undefined ||
      !foldedImportAt(folds.currentImportGroups(), expanded, lineIndex)
    ) {
      focusRequest.current ??= cursorLocation(activeDiff.current);
    }
    openAtFileStart.current = false;
    followLine.current = false;
    pendingScroll.current = true;
    pendingLayoutRender.current = true;
  }

  /** File selection starts at its first hunk, independently of keyboard navigation. */
  function selectFile(fileIndex: number, animate = true) {
    if (fileIndex !== index)
      fileTiming.current = { file: files[fileIndex], started: performance.now(), finished: false };
    focusRequest.current = undefined;
    openAtFileStart.current = true;
    followLine.current = false;
    scrolling.current?.cancel();
    if (animate) slideToFile(fileIndex);
    releaseRevealKeys();
    pendingScroll.current = true;
    update((current) => openFile(current, fileIndex));
  }

  /** Explicit file choices are jumps; reading across hunks still uses selectFile directly. */
  function jumpToFile(fileIndex: number) {
    navigation.jump(fileNavigationTarget(fileIndex), currentNavigationTarget());
    selectFile(fileIndex);
  }

  /** Use source coordinates rather than hydrated row indexes in browser entries. */
  function currentNavigationTarget(): ReviewNavigationTarget {
    return {
      path: file.name,
      line: focusRequest.current ?? cursorLocation(activeDiff.current),
    };
  }

  /** A file checkpoint identifies its normal first readable hunk when one exists. */
  function fileNavigationTarget(fileIndex: number): ReviewNavigationTarget {
    const target = files[fileIndex];
    const first = firstNonImportHunk(
      target,
      importGroups(target, sources.contentsOf(target)),
      new Set(),
      0,
    );
    return {
      path: target.name,
      line: lineLocation(target, first?.index ?? hunkStarts(target)[0]),
    };
  }

  /** Browser traversal restores lines even when the pathname did not change. */
  function restoreNavigation(target: ReviewNavigationTarget) {
    if (target.line) goToCode(target.line);
    else {
      const fileIndex = files.findIndex((file) => file.name === target.path);
      if (fileIndex >= 0) selectFile(fileIndex, false);
    }
  }

  /** Accept search as one jump from where search opened, not from its last preview. */
  function acceptSearchResult(fileIndex: number, line?: ReviewLine & { hidden?: boolean }) {
    const target = line ? { path: files[fileIndex].name, line } : fileNavigationTarget(fileIndex);
    navigation.jump(target, searchOrigin.current ?? currentNavigationTarget());
    selectSearchResult(fileIndex, line);
  }

  /** Capture the origin before a reopened search can focus and preview its saved result. */
  function openReviewSearch() {
    if (!searchOpen) searchOrigin.current = currentNavigationTarget();
    setSearchOpen(true);
  }

  /** Search uses source coordinates so folded and hydrated rows remain addressable. */
  function selectSearchResult(fileIndex: number, line?: ReviewLine & { hidden?: boolean }) {
    selectFile(fileIndex);
    if (line) requestLine(line, Boolean(line.hidden));
  }

  /**
   * Ask the next render to put the cursor on a source line, revealing the rows it needs.
   *
   * A deleted line needs nearby deletions open; a line outside the patch's hunks needs unmodified
   * lines open.
   */
  function requestLine(line: ReviewLine, unmodified: boolean) {
    focusRequest.current = line;
    openAtFileStart.current = false;
    update((current) => revealLine(current, line, unmodified));
  }

  /** Slash-search replaces review search rather than stacking on it. */
  function openFileSearch() {
    fileSearch.start();
    setSearchOpen(false);
  }

  /** Reveal a match using source coordinates, preserving this file's existing reveal state. */
  function selectFileSearchResult(match: FileSearchMatch) {
    navigation.jump({ path: file.name, line: match }, currentNavigationTarget());
    requestLine(match, Boolean(match.hidden));
    followLine.current = false;
    pendingScroll.current = true;
    update(countNavigation);
  }

  /** Escape clears highlights and returns keyboard reading to the diff. */
  function closeFileSearch() {
    fileSearch.close();
    viewport.current?.focus({ preventScroll: true });
  }

  /** Capture source identity and reveal state without handing review focus to the reference. */
  function freezeLine() {
    const row = diffRoot()?.querySelector<HTMLElement>("[data-biff-focused]");
    if (!row) return;
    const lineIndex = rowLineIndex(row);
    const location = lineLocation(activeDiff.current, lineIndex);
    if (!location) return;
    const original = lineLocation(file, lineIndex);
    scrolling.current?.cancel();
    setHistorical(undefined);
    setFrozen({
      file,
      location,
      screenTop: row.getBoundingClientRect().top,
      expandedImports: new Set(expanded),
      showDeletions: reveal.deletions || reveal.deletionPeek,
      showUnmodified:
        reveal.unmodified ||
        reveal.unmodifiedPeek ||
        original?.line !== location.line ||
        original?.side !== location.side,
      request: (frozen?.request ?? 0) + 1,
    });
    viewport.current?.focus({ preventScroll: true });
  }

  /** Closing the reference does not change the main file or reading cursor. */
  function closeFrozen() {
    setFrozen(undefined);
    setHistorical(undefined);
    viewport.current?.focus({ preventScroll: true });
  }

  /** Open old hunks without changing the current file, selection, or scroll target. */
  function openHistorical() {
    setFrozen(undefined);
    setHistorical({
      path: file.name,
      location: cursorLocation(activeDiff.current),
      request: (historical?.request ?? 0) + 1,
    });
    viewport.current?.focus({ preventScroll: true });
  }

  /** Historical coordinates are only a proximity hint, including after main-pane file navigation. */
  function selectHistoricalHunk(line: ReviewLine) {
    const fileIndex = files.findIndex((entry) => entry.name === historical?.path);
    if (fileIndex < 0) return;
    const closest = closestHunkLine(files[fileIndex], line);
    if (!closest) return;
    navigation.jump({ path: files[fileIndex].name, line: closest }, currentNavigationTarget());
    selectSearchResult(fileIndex, closest);
    viewport.current?.focus({ preventScroll: true });
  }

  /** Forget held reveal keys and a pending context layout when the file changes. */
  function releaseRevealKeys() {
    deletionPress.current = false;
    unmodifiedPress.current = false;
    pendingLayoutRender.current = false;
  }

  /**
   * Cross-file navigation starts with that file's normal collapsed view.
   *
   * `next` comes from a hunk transition. When it is the current navigation, nothing moved.
   */
  function navigateTo(next: ViewerNavigation) {
    if (next === latestNav.current) return;
    const fileChanged = next.fileIndex !== index;
    focusRequest.current = undefined;
    if (fileChanged)
      fileTiming.current = {
        file: files[next.fileIndex],
        started: performance.now(),
        finished: false,
      };
    openAtFileStart.current = fileChanged && next.hunkIndex === 0;
    followLine.current = false;
    if (fileChanged) scrolling.current?.cancel();
    slideToFile(next.fileIndex);
    if (fileChanged) releaseRevealKeys();
    pendingScroll.current = true;
    update(() => next);
  }

  /** Apply a navigation transition to the latest navigation, and render the result. */
  function update(transition: (current: ViewerNavigation) => ViewerNavigation) {
    const next = transition(latestNav.current);
    if (next === latestNav.current) return;
    latestNav.current = next;
    setNav(next);
  }

  // Choose once after saved progress arrives; later saves and cross-tab updates must not steal focus.
  useEffect(() => {
    if (initialReviewSelection.current || !props.review || !progress.ready) return;
    initialReviewSelection.current = true;
    if (latestNav.current.seq > 0 || props.focus) return;

    // Explicit file URLs win over resuming elsewhere, but can still resume a hunk in that file.
    const stop = initialReviewStop({
      reviewed: files.map((_entry, fileIndex) => isFileReviewed(fileIndex)),
      hunks: progress.hunks,
      routeFile: initialRoute.current?.file === undefined ? undefined : index,
      needsReview: (entry) =>
        !progress.reviewed(entry) &&
        !isImportOnly(
          entry,
          importGroups(files[entry.fileIndex], sources.contentsOf(files[entry.fileIndex])),
        ),
    });
    if (!stop) return;
    const fileIndex = stop.fileIndex;
    const hunk = stop.hunk;
    if (fileIndex === index && (!hunk || cursorLineIndex() === hunk.selected)) return;
    if (fileIndex !== index) selectFile(fileIndex, false);
    if (hunk) {
      openAtFileStart.current = false;
      pendingScroll.current = true;
      update((current) => ({
        ...current,
        fileIndex,
        hunkIndex: hunk.hunkIndex,
        lineIndex: hunk.selected,
      }));
    }
  }, [files, progress, alias, props.focus]);

  /** Navigate immediately; saving the reviewed file must not block further navigation. */
  function markViewedAndMove(direction: 1 | -1) {
    if (!props.review) return;
    const fileIndex = index;
    const next = index + direction;
    if (next >= 0 && next < files.length) selectFile(next);
    progress.saveFile(fileIndex, true);
  }

  /** File state is derived from text hunks and explicit non-text review units. */
  function isFileReviewed(fileIndex: number): boolean {
    const entry = files[fileIndex];
    const groups = importGroups(entry, sources.contentsOf(entry));
    const hunks = progress.hunks.filter(
      (hunk) => hunk.fileIndex === fileIndex && !isImportOnly(hunk, groups),
    );
    return fileReviewed(
      entry.name,
      [...hunks, ...progress.metadata.filter((unit) => unit.path === entry.name)],
      progress.reviewed,
    );
  }

  /** Step through readable rows, skipping collapsed deletion strips. */
  function moveLine(direction: 1 | -1) {
    // A keypress supersedes an unfinished resize anchor from opening the split.
    focusRequest.current = undefined;
    // Keyboard reading resumes even at a file boundary; Space must not click a stale toolbar button.
    viewport.current?.focus({ preventScroll: true });
    const root = diffRoot();
    // `rows` holds only the mounted source rows, in display order. `current` is the
    // focused row's position among them, or -1 when it is outside the mounted window.
    const rows = Array.from(root?.querySelectorAll<HTMLElement>("[data-line]") ?? []);
    const current = rows.findIndex((row) => row.hasAttribute("data-biff-focused"));
    let next = current + direction;
    // Only measure candidate rows, rather than every line in a large PR on each repeat.
    // Collapsed deletion folds contain no source rows, so they are not reading stops.
    while (rows[next] && rows[next].getBoundingClientRect().height === 0) next += direction;
    // Use the DOM only when the cursor is mounted; with `current` -1, `next` would
    // be the first mounted row, not the row after the cursor. `rows[next]` is also
    // undefined when the step runs off the mounted window.
    const target = current >= 0 ? rows[next] : undefined;
    if (!target) {
      // A viewport edge is not a file edge. Locate the next source row before
      // asking Pierre to mount it and measure its actual bounds.
      const from = cursorLineIndex();
      if (from === undefined) return;
      const diff = activeDiff.current;
      const row = nextReadableRow(diff, from, direction, {
        foldedRanges: resolveFoldedRanges(diff),
        importGroups: folds.currentImportGroups(),
        expanded,
        renderable: (line) => Boolean(diffInstance.current?.isLineRenderable(line)),
      });
      if (row !== undefined) selectLine(row, true, true);
      return;
    }

    const lineIndex = rowLineIndex(target);
    selectLine(lineIndex, true, true);
  }

  /** Share the navigation cursor between mouse selection and keyboard movement. */
  function selectLine(lineIndex: number, center: boolean, follow = false) {
    openAtFileStart.current = false;
    followLine.current = follow;
    if (!center) scrolling.current?.cancel();

    pendingScroll.current = center;
    update((current) => selectRow(current, structure, lineIndex));
  }

  /** Include scroll/layout work from layout effects, which can run after onPostRender returns. */
  function scrollToHunk() {
    measureFileTiming(file, "scroll and layout (inclusive)", scrollToHunkNow);
  }

  /**
   * Use rendered row positions because wrapping and collapsed deletions change heights.
   *
   * This runs after Pierre renders, and from an effect when the cursor, the file
   * or the shown context changes. Most early returns wait for one of those later calls: the right
   * file, source or layout is not mounted yet.
   * The steps are: wait until ready, maybe move the cursor (resume, focus request,
   * folded import), then mark the cursor's row and scroll to it if a scroll is pending.
   */
  function scrollToHunkNow() {
    const element = viewport.current;
    if (!element) return;
    // File switches can run effects before Pierre replaces the previous file's rows.
    if (renderedFile.current !== file || activeDiff.current.name !== file.name) return;
    // Asynchronous context expansion can leave the previous source layout mounted.
    if (pendingLayoutRender.current) return;
    // A focus request for another file means the file switch has not landed yet.
    if (
      focusRequest.current &&
      focusRequest.current.path !== file.name &&
      focusRequest.current.path !== file.prevName
    )
      return;
    // Wait for full source while it may still fold imports and move rows.
    // A failed lookup stops waiting and shows the patch as it is.
    if (needsImportSource && !sources.contentsOf(file) && !sources.failed(file)) return;
    // The file has no hunks, such as a mode-only change: show its top.
    const lineIndex = cursorLineIndex();
    if (lineIndex === undefined) {
      scrolling.current?.cancel();
      element.scrollTop = 0;
      pendingScroll.current = false;
      return;
    }
    // Pierre has not rendered this file's rows yet.
    const root = diffRoot();
    if (!root) return;
    // Explicit comment/search targets win over resuming at an unreviewed hunk.
    // On the first scroll of a newly opened file in a review, move the cursor to
    // the first unreviewed hunk that is not inside a folded import group. The
    // position change renders again and lands back here with the new cursor.
    if (!focusRequest.current && openAtFileStart.current && lastScrolledFile.current !== file) {
      const resumed = resumeAtFileStart(nav, structure);
      if (resumed !== nav) {
        update(() => resumed);
        return;
      }
    }
    // Resolve a focus request (a comment, search hit or restored line) to a row.
    if (focusRequest.current && root) {
      const request = focusRequest.current;
      // Unmodified lines were requested but full source is still loading.
      if (
        (reveal.unmodified || reveal.unmodifiedPeek) &&
        activeDiff.current.isPartial &&
        props.loadDiffFiles
      )
        return;
      // The target is inside a folded import group; this expands it, then renders again.
      if (folds.revealImportLocation(request)) return;
      const match = findDiffLine(root, activeDiff.current, request);
      if (match) {
        const matchedIndex = rowLineIndex(match);
        if (nav.lineIndex !== matchedIndex) {
          // Pierre can render again before React commits the remapped cursor.
          // Retain the file coordinate until the new renderer index is in state.
          selectLine(matchedIndex, pendingScroll.current, followLine.current);
          return;
        }
        // The cursor is already on the target, so the request is done.
        focusRequest.current = undefined;
      }
      // Not mounted: ask Pierre to mount it, then render again.
      if (!match && revealVirtualLine(request)) return;
      // Rows are mounted but none matches, so the line is not in this diff. With
      // no rows mounted yet, keep the request for a later render.
      if (!match && root.querySelector("[data-line]")) {
        focusRequest.current = undefined;
        setError("That line is outside the context included in this diff.");
      }
    }
    // The cursor sits inside a folded import group. Move it to the next visible
    // hunk, or with none left, clear the highlight and show the top of the diff.
    const unfolded = leaveFoldedImport(nav, structure);
    if (unfolded !== nav) {
      if (unfolded) {
        pendingScroll.current = true;
        update(() => unfolded);
      } else {
        for (const previous of root!.querySelectorAll("[data-biff-focused]"))
          previous.removeAttribute("data-biff-focused");
        // Scroll the diff's top to 8px below the viewport's top, past the centering
        // spacer. The 8px is a small visual gap, as in the file-start scroll below.
        element.scrollTop +=
          diffContainer()!.getBoundingClientRect().top - element.getBoundingClientRect().top - 8;
        lastScrolledFile.current = file;
        pendingScroll.current = false;
      }
      return;
    }
    const sourceLine = root.querySelector<HTMLElement>(
      `[data-line][data-line-index^="${lineIndex},"], [data-line][data-line-index="${lineIndex}"]`,
    );
    // The cursor's row is outside the mounted window. Only a pending scroll asks
    // Pierre to mount it; otherwise leave the viewport where the user put it.
    if (!sourceLine) {
      if (pendingScroll.current) {
        const location = lineLocation(activeDiff.current, lineIndex);
        if (location) revealVirtualLine(location);
      }
      return;
    }
    const line = sourceLine;
    for (const previous of root!.querySelectorAll("[data-biff-focused]"))
      previous.removeAttribute("data-biff-focused");
    line.setAttribute("data-biff-focused", "");
    const location = lineLocation(activeDiff.current, lineIndex);
    if (location) {
      saveReviewPosition(positionScope, location);
      if (!searchOpen) navigation.remember({ path: file.name, line: location });
      const hunk = focusedHunk(file, progress.hunks, location);
      if (hunk) history.see(hunk);
    }
    // The row is marked and remembered. Only scroll when a caller asked to.
    if (!pendingScroll.current) return;
    const bounds = measureFileTiming(file, "selected-row layout read", () =>
      line.getBoundingClientRect(),
    );
    // Animate navigation within a file, but avoid sweeping through unrelated code
    // when opening a new file. Repeated keypresses share one moving scroll target.
    const smooth =
      lastScrolledFile.current === file && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    const openingAtStart = lastScrolledFile.current !== file && openAtFileStart.current;
    const content = diffContainer()!;
    // Skip the centering spacer on file load so code starts beside the picker.
    // Both branches compute a target scrollTop. `scrollTop + (rect.top - viewport top)`
    // is the scrollTop that puts that rect's top at the viewport's top.
    // - File start: that position for the diff, minus an 8px gap above the code.
    // - Centering: add half the row's height and subtract half the viewport's.
    //   I.e. scrollTop 1000, viewport top 50 and height 800, row top 650 and
    //   height 20: 1000 + 650 + 10 - 50 - 400 = 1210, which centers the row.
    const top = openingAtStart
      ? measureFileTiming(
          file,
          "file-start layout reads",
          () =>
            element.scrollTop +
            content.getBoundingClientRect().top -
            element.getBoundingClientRect().top -
            8,
        )
      : measureFileTiming(
          file,
          "centering layout reads",
          () =>
            element.scrollTop +
            bounds.top +
            bounds.height / 2 -
            element.getBoundingClientRect().top -
            element.clientHeight / 2,
        );
    scrolling.current ??= createSmoothScroll(element);
    if (followLine.current) scrolling.current.follow(top, smooth);
    else scrolling.current.to(top, smooth, "navigation");
    rememberScrollHeight(element);
    lastScrolledFile.current = file;
    pendingScroll.current = false;
  }

  /** Reveal an offscreen source coordinate through Pierre's native layout estimate. */
  function revealVirtualLine(location: ReviewLine): boolean {
    const instance = diffInstance.current;
    if (!instance || instance.fileDiff !== activeDiff.current) return false;
    scrolling.current?.cancel();
    return revealDiffLine(
      instance,
      virtualizer,
      location,
      (viewport.current?.clientHeight ?? 0) / 2,
    );
  }

  useEffect(() => {
    scrollToHunk();
    finishImportPreparation();
  }, [
    file,
    nav.fileIndex,
    nav.hunkIndex,
    nav.lineIndex,
    nav.seq,
    reveal,
    progress.ready,
    reconciliation.complete,
  ]);

  useEffect(() => {
    const container = diffContainer();
    if (container && renderedFile.current === file)
      syncLineComments(
        container,
        file,
        comments?.inlineThreads ?? [],
        comments?.onOpen ? openLineComments : undefined,
      );
  }, [file, comments?.inlineThreads, comments?.onOpen]);

  /** A shared gutter opens a chooser; an unambiguous gutter keeps its direct-open behavior. */
  function openLineComments(selection: CommentSelection) {
    if (selection.threadIds && selection.threadIds.length > 1) setLineThreadPicker(selection);
    else comments?.onOpen?.(selection);
  }

  /** Copy the trimmed source line without line numbers, diff markers, or comment previews. */
  async function yankLine() {
    const row = diffRoot()?.querySelector<HTMLElement>("[data-biff-focused]");
    if (!row) return;
    const diff = activeDiff.current;
    const location = lineLocation(diff, rowLineIndex(row));
    const text = location && lineText(diff, location);
    if (text === undefined) return;
    try {
      await navigator.clipboard.writeText(text.trim());
      setCopied((count) => count + 1);
    } catch {
      setCopied(0);
      setError("Could not copy line. Check clipboard permissions and press y to retry.");
    }
  }

  useEffect(() => {
    if (!props.focus) return;
    jumpToCode(props.focus);
  }, [props.focus]);

  /**
   * Use current hunks as a best-effort destination for historical comment coordinates.
   *
   * Files without text hunks still open. Only exact targets may expand unchanged source.
   */
  function goToCode(location: CodeLocation) {
    const fileIndex = files.findIndex(
      (entry) => entry.name === location.path || entry.prevName === location.path,
    );
    if (fileIndex < 0) return;
    const target = files[fileIndex];
    const line = location.approximate ? closestDiffLine(target, location) : location;
    selectFile(fileIndex);
    if (line) {
      // GitHub can attach current comments to unchanged lines outside the patch's context.
      const included = target.hunks.some((section) => {
        const start = line.side === "LEFT" ? section.deletionStart : section.additionStart;
        const count = line.side === "LEFT" ? section.deletionCount : section.additionCount;
        return line.line >= start && line.line < start + count;
      });
      requestLine(line, !included);
    }
    setFileCommentsOpen(false);
    requestAnimationFrame(() => viewport.current?.focus({ preventScroll: true }));
  }

  useEffect(() => {
    if (!viewport.current) return;
    return installClickSelection(viewport.current, (lineIndex) => {
      focusRequest.current = undefined;
      selectLine(lineIndex, false);
    });
  }, [file]);

  /** Resolve historical comments before recording their best-effort current coordinate. */
  function jumpToCode(location: CodeLocation, origin?: CodeLocation) {
    const target = files.find(
      (file) => file.name === location.path || file.prevName === location.path,
    );
    if (!target) return;
    const line = location.approximate
      ? closestDiffLine(target, location)
      : { ...location, path: target.name };
    navigation.jump(
      { path: target.name, line },
      origin ? { path: origin.path, line: origin } : currentNavigationTarget(),
    );
    goToCode(location);
  }

  /** Ctrl-click checkpoints its clicked source row, not an unrelated keyboard cursor. */
  function goToSymbol(symbol: ReviewSymbol, origin?: CodeLocation) {
    jumpToCode(symbol, origin);
  }

  const features: ViewerFeatures = {
    review: Boolean(props.review),
    symbols: Boolean(props.symbolSource),
    comments: Boolean(comments?.onOpen),
    historicalHunks: Boolean(props.historical) && historicalHunkCount > 0,
    closable: Boolean(frozen || historical || fileSearchOpen),
  };
  const shortcuts = viewerShortcutList(features);
  // Each command does its own work; viewerKeyCommand decides which one a key press means.
  const keyCommands: Record<ViewerKeyCommand, (event: KeyboardEvent) => void> = {
    findSymbol: always(() => {
      setSearchOpen(false);
      setSymbolPicker({});
    }),
    pickFile: always(() => {
      setSearchOpen(false);
      setFilePickerOpen(true);
    }),
    searchReview: always(openReviewSearch),
    closeFollowUps: always(() => setFollowUpsOpen(false)),
    searchFile: always(openFileSearch),
    closeFileSearch: always(closeFileSearch),
    closeReference: always(closeFrozen),
    freezeLine: once(freezeLine),
    copyLine: once(() => void yankLine()),
    flagFollowUp: once(followUpHunk),
    nextFollowUp: once(() => moveFollowUp(1)),
    previousFollowUp: once(() => moveFollowUp(-1)),
    completeHunk: once(() => completeHunk(false)),
    completeMatching: once(() => completeHunk(true)),
    openFileComments: once(() => setFileCommentsOpen(true)),
    openLineComments: commentOnFocusedLine,
    toggleDeletions: once(() =>
      update((current) => updateReveal(current, { deletions: !current.reveal.deletions })),
    ),
    peekDeletions: once(() => {
      deletionPress.current = true;
      update((current) => updateReveal(current, { deletionPeek: true }));
    }),
    unmodifiedUnavailable: always(() =>
      setError(
        "This patch does not include the omitted lines. Open its working-copy or PR review to expand them.",
      ),
    ),
    toggleUnmodified: once(() => {
      if (!reveal.unmodifiedPeek) anchorUnmodified();
      update((current) => updateReveal(current, { unmodified: !current.reveal.unmodified }));
    }),
    peekUnmodified: once(() => {
      if (!reveal.unmodified && !reveal.unmodifiedPeek) anchorUnmodified();
      unmodifiedPress.current = true;
      update((current) => updateReveal(current, { unmodifiedPeek: true }));
    }),
    nextHunk: always(() => moveToHunk(1)),
    previousHunk: always(() => moveToHunk(-1)),
    nextLine: always(() => moveLine(1)),
    previousLine: always(() => moveLine(-1)),
    openHistorical: once(openHistorical),
    markFileReviewed: once(() => markViewedAndMove(1)),
    previousFile: always(() => moveFile(-1)),
    nextFile: always(() => moveFile(1)),
  };

  // Register again after every render, as the previous 28-dependency effect nearly did. Window
  // listeners run in registration order, and the shell's go-to sequences also use n and r, so the
  // viewer stays after listeners that mount or re-register in between.
  useEffect(() => {
    /** Leave native controls and text selection shortcuts alone. */
    function onKeyDown(event: KeyboardEvent) {
      const origin = event.composedPath()[0];
      const command = viewerKeyCommand(event, {
        ...features,
        pickerOpen: Boolean(filePickerOpen || fileCommentsOpen || lineThreadPicker || symbolPicker),
        searchOpen,
        followUpsOpen,
        fileSearchOpen,
        referenceOpen: Boolean(frozen || historical),
        overlays: {
          comment: Boolean(document.querySelector("[data-comment-overlay]")),
          popover: Boolean(document.querySelector("[popover]:popover-open")),
          dialog: Boolean(document.querySelector("dialog[open]")),
          ariaDialog: Boolean(document.querySelector('[role="dialog"]:not([popover])')),
        },
        filePrepared: preparedFile.current === file,
        matched: matchesShortcut(event, shortcuts),
        fromButton: origin instanceof Element && Boolean(origin.closest("button")),
        canExpandUnmodified: !file.isPartial || Boolean(props.loadDiffFiles),
      });
      if (command) keyCommands[command](event);
    }

    /** Shift+D restores the toggle state when either key is released. */
    function onKeyUp(event: KeyboardEvent) {
      if (unmodifiedPress.current && (event.code === "KeyU" || event.key === "Shift")) {
        unmodifiedPress.current = false;
        if (!reveal.unmodified) anchorUnmodified();
        update((current) => updateReveal(current, { unmodifiedPeek: false }));
      }
      if (!deletionPress.current || (event.code !== "KeyD" && event.key !== "Shift")) return;
      deletionPress.current = false;
      update((current) => updateReveal(current, { deletionPeek: false }));
    }

    /** A lost keyup must not leave temporary deletions stuck open. */
    function endDeletionPeek() {
      scrolling.current?.cancel();
      if (unmodifiedPress.current) {
        unmodifiedPress.current = false;
        if (!reveal.unmodified) anchorUnmodified();
        update((current) => updateReveal(current, { unmodifiedPeek: false }));
      }
      if (!deletionPress.current) return;
      deletionPress.current = false;
      update((current) => updateReveal(current, { deletionPeek: false }));
    }

    const unregister = registerShortcuts(shortcuts, onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", endDeletionPeek);
    return () => {
      unregister();
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", endDeletionPeek);
    };
  });

  /** Open the focused line's threads, or start a comment there; without a focused line, c does nothing. */
  function commentOnFocusedLine(event: KeyboardEvent) {
    const root = diffRoot();
    const row = root?.querySelector<HTMLElement>("[data-biff-focused]");
    const location = row && lineLocation(file, rowLineIndex(row));
    if (!row || !location) return;
    event.preventDefault();
    if (event.repeat) return;
    const gutter = Array.from(
      root!.querySelectorAll<HTMLElement>("[data-gutter] > [data-line-index]"),
    ).find((entry) => entry.dataset.lineIndex === row.dataset.lineIndex);
    const button = gutter?.querySelector<HTMLButtonElement>("[data-biff-comments]");
    if (button) button.click();
    else comments?.onOpen?.({ line: location, anchor: prepareCommentAnchor(row) });
  }

  /** Jump to the previous or next file, staying put at either end. */
  function moveFile(direction: 1 | -1) {
    const fileIndex = index + direction;
    if (fileIndex >= 0 && fileIndex < files.length) jumpToFile(fileIndex);
  }

  return (
    <SymbolNavigationContext.Provider value={symbolNavigation}>
      <div
        className="app"
        // Without these, dropping a file makes the browser navigate away from the review.
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => event.preventDefault()}
      >
        <div className="reading-pane">
          {props.review &&
            reviewProgressTarget &&
            createPortal(
              <ReviewProgress
                reviewed={totalReviewedHunks}
                total={reviewableHunks.length}
                ready={progress.ready && reconciliation.complete}
              />,
              reviewProgressTarget,
            )}
          <section className="filebar" aria-label="File navigation">
            <div className="file-navigation">
              <div className="file-position">
                <ProgressRing
                  label={`${reviewedFileCount} of ${files.length} files reviewed`}
                  fraction={files.length ? reviewedFileCount / files.length : 0}
                />
                <span aria-label={`File ${index + 1} of ${files.length}`}>
                  <strong>{index + 1}</strong> / {files.length}
                </span>
              </div>
              <FileRail
                entries={entries}
                index={index}
                viewedFiles={reviewedFiles}
                unreadThreads={unreadThreadsByFile}
                onSelect={jumpToFile}
                onOpenComments={(fileIndex) => {
                  if (fileIndex !== index) jumpToFile(fileIndex);
                  setFileCommentsOpen(true);
                }}
                currentReviewToggle={
                  props.review && (
                    <FileReviewToggle
                      path={file.name}
                      reviewed={sourceReady && isFileReviewed(index)}
                      ready={progress.ready && sourceReady}
                      loading={!sourceReady}
                      fraction={fileHunks.length ? reviewedHunkCount / fileHunks.length : undefined}
                      onToggle={() => progress.saveFile(index, !isFileReviewed(index))}
                    />
                  )
                }
                currentProgress={
                  props.review && (
                    <FileHunkProgress
                      path={file.name}
                      reviewed={reviewedHunkCount}
                      total={fileHunks.length}
                      ready={progress.ready}
                    />
                  )
                }
              />
              {!searchControlTarget && (
                <div className="file-search">
                  <FindButton onClick={openReviewSearch} />
                </div>
              )}
            </div>
            {searchControlTarget &&
              createPortal(<FindButton onClick={openReviewSearch} />, searchControlTarget)}
            <nav className="file-toolbar" aria-label="File review controls">
              <div className="file-status">
                {props.symbolSource && (
                  <button
                    onClick={() => setSymbolPicker({})}
                    title="Find declarations in this review (Ctrl/Cmd+O)"
                  >
                    Symbols
                  </button>
                )}
                {props.historical && historicalHunkCount > 0 && (
                  <button
                    onClick={() => openHistorical()}
                    title="Show previously seen hunks that are no longer current in this file (H)"
                    aria-pressed={Boolean(historical)}
                  >
                    Historical ({historicalHunkCount})
                  </button>
                )}
                <button onClick={freezeLine} title="Freeze current line in a reference pane (f)">
                  Freeze
                </button>
                {props.review && (
                  <button
                    className={followUpTargets.length ? "follow-up-active" : ""}
                    onClick={() => setFollowUpsOpen((open) => !open)}
                  >
                    Follow-ups ({followUpTargets.length})
                  </button>
                )}
                {followUpIndex >= 0 && (
                  <span className="follow-up-active" role="status">
                    Follow-up {followUpIndex + 1} of {followUpTargets.length}
                  </span>
                )}
                {comments?.onOpen && (
                  <button
                    onClick={() => setFileCommentsOpen(true)}
                    title="Unresolved threads: this file / entire review (C)"
                  >
                    Comments ({fileThreadCount}/{reviewThreadCount})
                  </button>
                )}
              </div>
            </nav>
          </section>

          {fileSearchOpen && (
            <FileSearch
              key={file.name}
              file={file}
              query={fileSearch.query}
              request={fileSearch.request}
              location={cursorLocation(activeDiff.current)}
              loadContents={props.loadDiffFiles ? loadSearchContents : undefined}
              onQueryChange={fileSearch.setQuery}
              onSelect={selectFileSearchResult}
              onClose={closeFileSearch}
            />
          )}

          {props.review && (
            <ActivityStatus
              scope={`load:${alias}/progress`}
              label="Prepare review progress"
              error={progress.error}
              retry={progress.retry}
            />
          )}
          {props.review && <ActivityScope scope={progress.scope} />}
          {props.historical && <ActivityScope scope={history.scope} />}
          <ActivityScope scope={followUps.scope} />
          {followUpsOpen && (
            <FollowUpList
              targets={followUpTargets}
              onOpen={showFollowUp}
              onClear={(item) => {
                if (item.type === "thread") followUps.thread(item.id, false);
                else if (props.progressHead) followUps.hunk(item, props.progressHead, false);
              }}
              onClose={() => setFollowUpsOpen(false)}
            />
          )}

          {error && (
            <div className="error" role="alert">
              {error}
              <button onClick={() => setError("")} aria-label="Dismiss error">
                ×
              </button>
            </div>
          )}
          {copied > 0 && (
            <div key={copied} className="clipboard-notice" role="status">
              Copied
            </div>
          )}

          <ActivityStatus
            label={
              sources.failed(file)
                ? `Load source · ${file.name}`
                : `Load source files (${sources.loads})`
            }
            loading={sources.loads > 0}
            error={sources.failed(file) ? `Could not load source for ${file.name}` : undefined}
            retry={() => void sources.retry()}
          />
          <ActivityStatus
            label="Load changes since review"
            error={sinceReview.error}
            retry={sinceReview.refresh}
          />
          <ActivityStatus label="Load hunk history" error={history.error} retry={history.refresh} />
          {props.symbolSource && (
            <ActivityStatus
              scope={symbols.scope}
              label={`Index review symbols · ${symbols.index.completed}/${symbols.index.total} files`}
              loading={symbolsPainted && symbols.index.state === "indexing"}
              error={symbols.index.errors.join("\n") || undefined}
              retry={symbols.retry}
            />
          )}
          <DiffPanes
            reference={
              historical && props.historical && props.review ? (
                <SymbolNavigationContext.Provider value={undefined}>
                  <HistoricalDiff
                    key={`${historical.path}:${historical.request}:${sinceReview.reviewId ?? ""}`}
                    review={props.review}
                    comparisonQuery={history.query}
                    path={historical.path}
                    location={historical.location}
                    onSelectHunk={selectHistoricalHunk}
                    onClose={closeFrozen}
                  />
                </SymbolNavigationContext.Provider>
              ) : (
                frozen && (
                  <FrozenDiff
                    key={frozen.request}
                    frozen={frozen}
                    contents={sources.contentsOf(frozen.file)}
                    loadContents={props.loadDiffFiles ? loadSearchContents : undefined}
                    onClose={closeFrozen}
                  />
                )
              )
            }
          >
            <div
              ref={stage}
              className="file-stage"
              data-imports-pending={!sourceReady || preparedFile.current !== file ? "" : undefined}
              aria-busy={!sourceReady || preparedFile.current !== file}
            >
              <div className="import-preparing" role="status">
                Preparing diff…
              </div>
              <main
                ref={attachViewport}
                className="viewport"
                aria-label="Diff reading surface"
                aria-hidden={preparedFile.current !== file ? true : undefined}
                inert={preparedFile.current !== file}
                tabIndex={0}
                onClickCapture={(event) => {
                  const origin = event.nativeEvent.composedPath()[0];
                  const expander =
                    origin instanceof Element
                      ? origin.closest("[data-expand-button], [data-unmodified-lines]")
                      : null;
                  if (expander && !expander.hasAttribute("data-fold-toggle")) anchorUnmodified();
                }}
                onClick={(event) => {
                  const origin = event.nativeEvent.composedPath()[0];
                  const button =
                    origin instanceof Element
                      ? origin.closest<HTMLElement>("[data-fold-toggle]")
                      : null;
                  if (button)
                    folds.setImportExpanded(
                      button.dataset.foldToggle!,
                      button.getAttribute("aria-expanded") !== "true",
                    );
                }}
              >
                <div className="surface">
                  {sourceReady && (
                    <DiffSurface
                      file={file}
                      contents={sources.contentsOf(file)}
                      virtualizer={virtualizer}
                      metrics={virtualMetrics}
                      options={{
                        resolveFoldedRanges,
                        getLayoutAnchor,
                        expandUnchanged: reveal.unmodified || reveal.unmodifiedPeek,
                        loadDiffFiles: props.loadDiffFiles ? loadDiffContents : undefined,
                        // Comment previews occupy the row's bottom padding; outline only its source text.
                        unsafeCSS: `${dividerCSS}
              [data-biff-focused] { opacity: 1; outline: 1px solid #bce99e; outline-offset: -1px; box-shadow: inset 3px 0 #bce99e; }
              [data-biff-focused][data-biff-comment-row] { outline: none; box-shadow: none; }
              [data-biff-focused][data-biff-comment-row]::before { content: ""; position: absolute; inset: 0 0 var(--biff-comment-height); outline: 1px solid #bce99e; outline-offset: -1px; box-shadow: inset 3px 0 #bce99e; pointer-events: none; }
            `,
                        onPostRender: onRender,
                        onDiffTiming,
                      }}
                    />
                  )}
                </div>
              </main>
            </div>
          </DiffPanes>
        </div>

        {filePickerOpen && (
          <FilePicker
            files={files}
            index={index}
            viewedFiles={reviewedFiles}
            hunkProgress={props.review ? fileHunkProgress : undefined}
            progressReady={!props.review || progress.ready}
            onSelect={jumpToFile}
            onClose={() => setFilePickerOpen(false)}
          />
        )}
        {symbolPicker && (
          <SymbolPicker
            index={symbols.index}
            candidates={symbolPicker.candidates}
            activityScope={symbols.scope}
            onSelect={(symbol) => goToSymbol(symbol, symbolPicker.origin)}
            onClose={() => setSymbolPicker(undefined)}
          />
        )}
        {fileCommentsOpen && (
          <FileComments
            files={files}
            path={file.name}
            threads={commentThreads}
            saveScopes={comments?.scopes}
            publicationScope={alias ? `github-comments:${alias}` : undefined}
            returnFocus={viewport.current}
            threadContent={comments?.content}
            activeThreadId={comments?.activeId}
            onRead={comments?.onRead}
            onComplete={
              comments?.onResolve
                ? (thread) => comments?.onResolve?.(thread, true, true)
                : undefined
            }
            onGoToCode={jumpToCode}
            onResolve={comments?.onResolve}
            onReply={(selection) => comments?.onOpen?.(selection)}
            onClose={() => setFileCommentsOpen(false)}
          />
        )}
        {lineThreadPicker && (
          <LineThreadPicker
            selection={lineThreadPicker}
            threads={commentThreads.filter((thread) =>
              lineThreadPicker.threadIds?.includes(thread.id),
            )}
            onClose={() => setLineThreadPicker(undefined)}
            onSelect={(thread) => {
              setLineThreadPicker(undefined);
              comments?.onOpen?.({
                line: thread.location,
                threadId: thread.id,
                anchor: lineThreadPicker.anchor?.row
                  ? prepareCommentAnchor(lineThreadPicker.anchor.row)
                  : lineThreadPicker.anchor,
              });
            }}
          />
        )}
        {searchOpen && (
          <SearchOverlay
            files={files}
            query={searchQuery}
            onQueryChange={setSearchQuery}
            selected={searchSelection}
            onSelectedChange={setSearchSelection}
            loadContents={props.loadDiffFiles ? loadSearchContents : undefined}
            onSelect={selectSearchResult}
            onAccept={acceptSearchResult}
            onClose={() => setSearchOpen(false)}
          />
        )}
      </div>
    </SymbolNavigationContext.Provider>
  );

  /** The unified row the cursor is on: its explicit line, or the first changed row of its hunk. */
  function cursorLineIndex(): number | undefined {
    return cursorRow(nav, file);
  }

  /** The cursor's source line in `diff`; undefined when the cursor has no row or the row no line. */
  function cursorLocation(diff: FileDiffMetadata): ReviewLine | undefined {
    const row = cursorLineIndex();
    return row === undefined ? undefined : lineLocation(diff, row);
  }

  /** Pierre's custom element for the mounted file, whose shadow root holds the diff rows. */
  function diffContainer() {
    return viewport.current?.querySelector<HTMLElement>("diffs-container") ?? undefined;
  }

  /** The shadow root that holds the mounted file's diff rows. */
  function diffRoot() {
    return diffContainer()?.shadowRoot ?? undefined;
  }

  /**
   * Load omitted context while retaining the selected file coordinate.
   *
   * Hydration changes unified indexes, so a saved renderer row index is insufficient.
   */
  async function loadContext(diff: Parameters<FileDiffContentsLoader>[0]) {
    const version = latestNav.current.seq;
    try {
      const contents = await sources.fetchSource(diff);
      if (version !== latestNav.current.seq) return contents;
      preserveSourceLocation();
      return contents;
    } catch (cause) {
      if (version === latestNav.current.seq) {
        setError(cause instanceof Error ? cause.message : "Could not load unmodified lines.");
        update((current) => updateReveal(current, { unmodified: false, unmodifiedPeek: false }));
      }
      throw cause;
    }
  }

  /**
   * Keep the latest reading cursor still when background syntax context upgrades the renderer.
   *
   * Source identity survives hydration even if the native renderer changes unified indexes.
   */
  function preserveSourceLocation() {
    if (focusRequest.current || renderedFile.current !== file) return;
    const root = diffRoot();
    const selected = root?.querySelector<HTMLElement>("[data-biff-focused]");
    const location = selected && lineLocation(activeDiff.current, rowLineIndex(selected));
    if (!location || !selected) return;
    scrolling.current?.cancel();
    focusRequest.current = location;
    pendingScroll.current = false;
  }
}

/** Open the review-wide search for files and symbols. */
function FindButton(props: { onClick(): void }) {
  return (
    <button
      onClick={props.onClick}
      title="Find files and symbols (Ctrl/Cmd+F)"
      aria-label="Find in review"
    >
      ⌕ Find
    </button>
  );
}

/**
 * Mark the whole current file reviewed or unreviewed, showing how many of its hunks are done.
 *
 * Files without reviewable hunks fill the ring once the file is reviewed. Auto-reviewed files,
 * such as lockfiles, cannot be toggled.
 */
function FileReviewToggle(props: {
  path: string;
  reviewed: boolean;
  /** Progress and the file's import source have loaded. */
  ready: boolean;
  loading: boolean;
  /** The share of reviewed hunks; missing when the file has none. */
  fraction?: number;
  onToggle(): void;
}) {
  const auto = isAutoReviewedFile(props.path);
  return (
    <button
      type="button"
      className="file-review-toggle"
      aria-label="File reviewed"
      aria-pressed={props.reviewed}
      disabled={!props.ready || auto}
      onClick={props.onToggle}
      title={
        auto
          ? "Auto-reviewed; excluded from hunk totals"
          : props.loading
            ? "Loading…"
            : props.reviewed
              ? "Mark file unreviewed"
              : "Mark whole file reviewed"
      }
    >
      <ProgressRing fraction={props.fraction ?? (props.reviewed ? 1 : 0)} />
    </button>
  );
}

/** Count the current file's reviewed hunks, such as "3/5". */
function FileHunkProgress(props: {
  path: string;
  reviewed: number;
  total: number;
  ready: boolean;
}) {
  // Generated files have no reviewable hunks; "0/0" would read like an unfinished file.
  if (isAutoReviewedFile(props.path))
    return (
      <span className="hunk-progress" title="Excluded from hunk totals">
        Auto-reviewed
      </span>
    );
  return (
    <span
      className="hunk-progress"
      role="progressbar"
      aria-label="Hunk review progress"
      aria-valuemin={0}
      aria-valuemax={Math.max(1, props.total)}
      aria-valuenow={props.ready ? props.reviewed : undefined}
      aria-valuetext={
        props.ready
          ? `${props.reviewed} of ${props.total} hunks reviewed`
          : "Loading review progress"
      }
    >
      <span aria-hidden="true">{props.ready ? `${props.reviewed}/${props.total}` : "…"}</span>
    </span>
  );
}

/** Run a key command, claiming the key so the browser and other shortcuts ignore it. */
function always(run: () => void) {
  return (event: KeyboardEvent) => {
    event.preventDefault();
    run();
  };
}

/** Run a key command once per press, ignoring auto-repeat while the key is held. */
function once(run: () => void) {
  return (event: KeyboardEvent) => {
    event.preventDefault();
    if (!event.repeat) run();
  };
}

/**
 * Keep the code in place when the viewport's height changes.
 *
 * Opening review controls or loading fonts changes the 50cqh spacer that centers the cursor, which
 * would move the code by half the change. The observer scrolls by that half back. Call the returned
 * function after each programmatic scroll, so the next change is measured from that height.
 */
function useResizeAnchor(
  viewport: RefObject<HTMLElement | null>,
  options: { canAnchor(): boolean; cancelScroll(): void },
) {
  // Despite its name, this holds the viewport's `clientHeight` (its visible height)
  // from the last measurement, not `element.scrollHeight`. Undefined until measured.
  const scrollHeight = useRef<number | undefined>(undefined);
  // The fraction of a pixel the browser dropped from the last anchored scroll.
  const resizeRemainder = useRef(0);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      const next = element.clientHeight;
      const height = scrollHeight.current;
      // Anchor only when there is an earlier height, the viewer allows it, and the
      // height really changed. The first observation only records the height.
      if (height !== undefined && options.canAnchor() && next !== height) {
        options.cancelScroll();
        // scrollTop rounds to pixels; retain half-pixels across successive layout changes.
        // The spacer is half the viewport, so the code moves by half the change.
        // Scroll by that half plus any dropped fraction, clamped to 0 through the
        // maximum scrollTop. I.e. growing from 800px to 851px at scrollTop 1000
        // targets 1025.5. If the browser keeps 1025, the 0.5 is added next time.
        const target = Math.max(
          0,
          Math.min(
            element.scrollHeight - next,
            element.scrollTop + (next - height) / 2 + resizeRemainder.current,
          ),
        );
        element.scrollTop = target;
        resizeRemainder.current = target - element.scrollTop;
      }
      scrollHeight.current = next;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  /** Record the height a programmatic scroll was measured at. */
  return function rememberScrollHeight(element: HTMLElement) {
    scrollHeight.current = element.clientHeight;
    resizeRemainder.current = 0;
  };
}
