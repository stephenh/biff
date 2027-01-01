import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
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
import { parsePatch } from "./patches";
import { orderCompanionFiles } from "../navigation/fileOrder";
import { VirtualizedFileDiff } from "@pierre/diffs";
import type { FileDiffContentsLoader, FileDiffMetadata, FileDiffOptions } from "@pierre/diffs";
import "../app/style.css";
import { useDeletionFolds } from "../folds/useDeletionFolds";
import { useDiffSources } from "./useDiffSources";
import { useImportFolds } from "../folds/useImportFolds";
import { installClickSelection } from "./clickSelection";
import { readDiffTextSelection } from "./diffTextSelection";
import { rephraseFromLine, rephraseFromSelection, type RephraseScope } from "./rephraseComment";
import {
  deletionFoldLine,
  deletionFolds,
  foldContains,
  type FoldedRange,
} from "../folds/deletionFolds";
import { readCaretAnchor, readLineAnchor } from "./lineAnchor";
import {
  closestHunkLine,
  closestDiffLine,
  hunkStarts,
  lineLocation,
  lineText,
  rowOf,
  type CodeLocation,
} from "../navigation/navigation";
import {
  anchorContext,
  countNavigation,
  cursorHunk,
  cursorRow,
  focusedHunk,
  followUpStep,
  goToHunk,
  initialNavigation,
  initialReviewStop,
  fileTarget,
  here,
  moveHunk,
  nextReadableRow,
  nextUnreviewed,
  openFile,
  openFollowUp,
  placeAtHunk,
  placeCursor,
  requestLine,
  resolve,
  selectRow,
  updateReveal,
  type ReviewNavigationTarget,
  type ReviewStructure,
  type ScrollMode,
  type ViewerNavigation,
} from "../navigation/viewerNavigation";
import type { ReviewLine } from "../../shared/discussions/discussion";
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
import { collapsedDeletionCSS, DiffSurface, semanticDividerCSS } from "./DiffSurface";
import { useStableCallback, useTouchInput } from "../ui/reactHooks";
import { importGroups, importGroupId } from "../folds/importFolds";
import { useHunkProgress } from "../progress/useHunkProgress";
import { useApprovalEdits } from "../progress/useApprovalEdits";
import { approvalCSS, syncApprovalEditsInDOM } from "./approvalHighlights";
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
import {
  fileReviewed,
  isAutoReviewedFile,
  isReviewableTextHunk,
} from "../../shared/progress/hunkProgress";
import { useActivity } from "../resources/activity";
import { activityKeys } from "../resources/activityKeys";
import { ReviewProgress, ReviewProgressTarget } from "../progress/ReviewProgress";
import { ProgressRing } from "../ui/ProgressRing";
import { FileComments } from "../discussions/FileComments";
import { fileRouteNames } from "../navigation/fileRoute";
import { useDiffEditing, type DiffEditingProps } from "./useDiffEditing";
import { canEditDiff } from "./fullSourceDiff";
import { DiffPanes } from "./DiffPanes";
import { FrozenDiff, type FrozenLocation } from "./FrozenDiff";
import { useDiffVirtualizer } from "./useDiffVirtualizer";
import { diffContainer, diffRowsOnScreen } from "./diffViewport";
import { useCursorScroll } from "./useCursorScroll";
import { useTouchCursor } from "./useTouchCursor";
import { TouchControls } from "./TouchControls";
import { HistoricalDiff } from "./HistoricalDiff";
import { useHunkHistory } from "../progress/useHunkHistory";
import { useSinceReview } from "../pullRequests/useSinceReview";
import { useReviewSymbols, type ReviewSymbolSource } from "../symbols/useReviewSymbols";
import { SymbolPicker } from "../symbols/SymbolPicker";
import { TestPicker } from "../symbols/TestPicker";
import { SymbolNavigationContext } from "../symbols/useDiffSymbols";
import { symbolLookup } from "../symbols/diffSymbols";
import { testLanguage, type ReviewSymbol } from "../../shared/symbols";
import { readReviewOpening, useReviewNavigation } from "../navigation/useReviewNavigation";
import type { ReviewRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { rowLineIndex } from "./diffViewport";
import { errorMessage } from "../../shared/errors";
import { FileToolbarIcon } from "./FileToolbarIcon";
import { FileTools } from "./FileTools";

export interface ViewerProps extends DiffEditingProps {
  symbolSource?: ReviewSymbolSource;
  /** The review whose progress, follow-ups and comments this diff shows; absent for one commit of a PR. */
  review?: ReviewRef;
  /** Offer previously seen hunks, which only a review's full comparison can match. */
  historical?: boolean;
  progressHead?: string;
  reconciliation?: boolean;
  comparisonBase?: string;
  reviewStateReady?: boolean;
  patch: string;
  focus?: CodeLocation & { request: number };
  loadDiffFiles?: FileDiffContentsLoader;
  /** The review's comment threads; one commit of a PR shows none. */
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
  /** A live review keeps this diff mounted while File comments owns the reader's focus. */
  onFileCommentsChange?(open: boolean): void;
  choosingLine?: boolean;
  /** A new thread can appear on the row while the reader has an unsent line comment. */
  hasLineDraft?(line: ReviewLine): boolean;
  /** Activity keys of the resources that own the threads, so their failures show in file comments. */
  activityKeys?: string[];
  onRead?: (thread: LineThread) => void;
  /** Save a thread's resolution in the background; the owner shows the change immediately. */
  onResolve?: (thread: LineThread, resolved: boolean) => void;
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
export function Viewer(props: ViewerProps): JSX.Element {
  const reviewProgressTarget = useContext(ReviewProgressTarget);
  const alias = props.review && reviewAlias(props.review);
  const [entries] = useState(() => orderCompanionFiles(parsePatch(props.patch)));
  const files = useMemo(() => entries.map((entry) => entry.file), [entries]);
  const routeNames = useMemo(() => fileRouteNames(files), [files]);
  const [opening] = useState(() => readReviewOpening(files, routeNames));
  const searchOrigin = useRef<ReviewNavigationTarget | undefined>(undefined);
  const followUps = useFollowUps(props.review);
  const [followUpsOpen, setFollowUpsOpen] = useState(false);
  const initialFollowUp = useRef(false);
  const initialReviewSelection = useRef(false);
  const [nav, setNav] = useState(() => initialNavigation(files, opening.fileIndex));
  // Transitions read the latest navigation, so several updates in one handler build on each other.
  // Callbacks that run between renders, such as a slow source request, also see the latest move.
  const latestNav = useRef(nav);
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
  // After the reader presses `r` without selecting text, the viewer waits one second for
  // `s`, `c`, or `l`.
  const rephrasePendingAt = useRef<number | undefined>(undefined);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  // Undefined while the picker is closed. `search` focuses the search field, which opens the keyboard
  // on a touch screen. `browse` leaves out the field, so a tap on the filename shows only the files.
  const [filePicker, setFilePicker] = useState<"search" | "browse">();
  const touch = useTouchInput();
  const [testPickerOpen, setTestPickerOpen] = useState(false);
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
  const [fileCommentsOpen, showFileComments] = useState(false);
  const [lineThreadPicker, setLineThreadPicker] = useState<CommentSelection>();
  const [searchQuery, setSearchQuery] = useState("");
  const [searchSelection, setSearchSelection] = useState<string>();
  const { viewport, virtualizer, diffInstance, attachViewport, virtualMetrics } =
    useDiffVirtualizer(() => {
      // Resizing may replace the mounted window, so scroll to the cursor again.
      const opening = latestNav.current.scroll.mode === "fileStart";
      if (!cursorScroll.pending() && !opening && renderedFile.current === file)
        cursorScroll.rescroll();
    });
  const stage = useRef<HTMLDivElement>(null);
  const fileSlide = useRef<{ file: (typeof files)[number]; slide: FileSlide } | undefined>(
    undefined,
  );
  const file = files[index];
  const previousHunks = useMemo(
    () => history.data?.hunks.filter((unit) => unit.path === file.name && !unit.present) ?? [],
    [history.data, file.name],
  );
  const navigation = useReviewNavigation({
    opening,
    files,
    routeNames,
    path: file.name,
    searchOpen,
    onNavigate: restoreNavigation,
  });
  // The frame that waits for the first file to paint before symbols start indexing.
  const filePaintFrame = useRef<number | undefined>(undefined);
  const fileSearch = useFileSearch(file, () => diffContainer(viewport.current));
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
  const unreadThreadCount = unreadThreadsByFile[file.name];

  const activeDiff = useRef(file.original);
  const cursorScroll = useCursorScroll({
    viewport,
    virtualizer,
    diffInstance,
    activeDiff,
    navigation: latestNav,
  });
  const touchCursor = useTouchCursor({
    viewport,
    navigation: latestNav,
    pending: cursorScroll.pending,
    select: (row) => selectLine(row, "none"),
  });
  const renderedFile = useRef<FileDiffMetadata | null>(null);
  const preparedFile = useRef<FileDiffMetadata | null>(null);
  const sources = useDiffSources({
    load: props.loadDiffFiles,
    files,
    file,
    index,
  });
  const needsImportSource = sources.needsImportSource;
  const editing = useDiffEditing({
    file,
    activeDiff,
    viewport,
    fetchSource: sources.fetchSource,
    beginFileEdit: props.beginFileEdit,
    liveEditAnchor: props.liveEditAnchor,
    placeCursor: (line) =>
      update((current) => placeCursor(current, { path: file.name, line, side: "RIGHT" })),
  });
  const fileEdit = editing.session;
  // Deleted lines stay collapsed while editing, unless the reader had opened them (see
  // `RevealState`).
  const editDeletionCSS =
    fileEdit && collapseOld && !reveal.deletions && !reveal.deletionPeek
      ? collapsedDeletionCSS
      : "";
  // These show in the page header. The progress error uses the progress resource's own key, so
  // the two show as one entry.
  useActivity({
    activityKey: props.review ? progress.activityKey : undefined,
    label: "Prepare review progress",
    error: props.review ? progress.error : undefined,
    retry: progress.retry,
  });
  useActivity({
    label: sources.failed(file)
      ? `Load source · ${file.name}`
      : `Load source files (${sources.loads})`,
    loading: sources.loads > 0,
    error: sources.failed(file) ? `Could not load source for ${file.name}` : undefined,
    retry: () => void sources.retry(),
  });
  useActivity({
    label: "Load changes since review",
    error: sinceReview.error,
    retry: sinceReview.refresh,
  });
  useActivity({ label: "Load hunk history", error: history.error, retry: history.refresh });
  useActivity({
    activityKey: props.symbolSource ? symbols.activityKey : undefined,
    label: `Index review symbols · ${symbols.index.completed}/${symbols.index.total} files`,
    loading: Boolean(props.symbolSource) && symbolsPainted && symbols.index.state === "indexing",
    error: props.symbolSource ? symbols.index.errors.join("\n") || undefined : undefined,
    retry: symbols.retry,
  });
  const folds = useImportFolds(file, sources.contentsOf, activeDiff);
  const expanded = folds.expanded;
  const historicalHunkCount = previousHunks.length;
  const fileImportGroups = importGroups(file, sources.contentsOf(file));
  // Build the comparison key once both reads settle. If one fails, use the other.
  const loadingBaselines =
    (!history.data && !history.error) || (!progress.approvals && !progress.error);
  const approvalEdits = useApprovalEdits(
    props.historical && reconciliation.complete && !loadingBaselines ? props.review : undefined,
    props.progressHead,
    props.comparisonBase ?? "",
    file,
    progress,
    previousHunks,
    fileImportGroups,
    expanded,
  );
  const selectedLocation = nav.cursor;
  const deletions = useDeletionFolds(
    file,
    collapseOld,
    fileImportGroups,
    reveal.deletions || reveal.deletionPeek ? selectedLocation : undefined,
    selectedLocation,
  );
  const reviewableHunks = useMemo(() => {
    const groups = files.map((entry) => importGroups(entry, sources.contentsOf(entry)));
    return progress.hunks.filter((hunk) => isReviewableTextHunk(hunk, groups));
  }, [files, progress.hunks, sources.version]);
  const fileHunks = useMemo(
    () => reviewableHunks.filter((hunk) => hunk.fileIndex === index),
    [reviewableHunks, index],
  );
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
    rendered: (fileIndex) =>
      fileIndex === index && activeDiff.current.name === file.name
        ? activeDiff.current
        : files[fileIndex],
    canLoadSource: Boolean(props.loadDiffFiles),
    hunks: progress.hunks,
    progressReady: Boolean(props.review) && progress.ready,
    reviewed: progress.reviewed,
    importGroups: (fileIndex) =>
      importGroups(files[fileIndex], sources.contentsOf(files[fileIndex])),
    openImportGroups: folds.currentImportGroups,
    expandedImports: folds.expandedIn,
    followUps: followUpTargets,
  };
  // Individual commit views have navigation stops but no saved review progress.
  const starts = useMemo(() => hunkStarts(file, false), [file]);
  const currentHunkIndex = cursorHunk(nav, structure, starts);
  const currentHunk = progress.hunks.find(
    (hunk) => hunk.fileIndex === index && hunk.hunkIndex === currentHunkIndex,
  );
  const hunkReviewed = currentHunk && progress.reviewed(currentHunk);
  // Cursor movement must not reclassify every file in a large review.
  const reviewedPaths = useMemo(
    () =>
      new Set(
        props.review
          ? files.filter((entry, fileIndex) => isFileReviewed(fileIndex)).map((entry) => entry.name)
          : [],
      ),
    [files, reviewableHunks, progress.metadata, progress.reviewed, alias],
  );
  const reviewedFileCount = reviewedPaths.size;
  const dividerCSS = useMemo(() => semanticDividerCSS(file), [file]);
  const reviewedCSS = useMemo(() => {
    // `rules` selects the code in reviewed hunks, and `numbers` selects the line numbers beside it.
    const rules: string[] = [];
    const numbers: string[] = [];
    for (const hunk of progress.hunks.filter(
      (entry) => entry.fileIndex === index && progress.reviewed(entry),
    )) {
      // Source line numbers remain stable when Pierre hydrates omitted context.
      for (let row = hunk.start; row <= hunk.end; row++) {
        const location = lineLocation(file, row);
        if (!location) continue;
        const type = changeTypeSelector(location);
        rules.push(`[data-line="${location.line}"]${type}`);
        // Dim only the number. Its gutter cell also holds the current hunk's bar and the comment badge,
        // so dimming the whole cell would dim them too.
        numbers.push(`[data-column-number="${location.line}"]${type} > [data-line-number-content]`);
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
          accents.push(`[data-column-number="${location.line}"]${changeTypeSelector(location)}`);
      }
    }
    return `${rules.length ? `${rules.join(",")} { box-shadow: inset -4px 0 #6caa87; }\n${[...rules, ...numbers].join(",")} { opacity: .58; }` : ""}\n${accents.length ? `${accents.join(",")} { box-shadow: inset 3px 0 #c599e8; --biff-history-width: 3px; }` : ""}`;
  }, [progress.hunks, progress.reviewed, index, file, historicalHunks]);
  // Approving and rendering need only this browser's approvals, hunks, and import source. The server's
  // reconciliation job feeds background totals and GitHub's Viewed checkbox, so the file never waits for it.
  const sourceReady =
    props.reviewStateReady !== false &&
    (!needsImportSource ||
      sources.contentsOf(file) !== undefined ||
      (!props.reconciliation && sources.failed(file))) &&
    (!props.review || progress.ready || (!props.reconciliation && Boolean(progress.error)));
  const finishRender = useStableCallback(() => {
    scrollToHunk();
    finishImportPreparation();
  });
  const resolveFoldedRanges = useMemo<
    NonNullable<FileDiffOptions<undefined, undefined>["resolveFoldedRanges"]>
  >(
    () => (diff) => {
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
    // While the reader edits, the line they type on stays still, not the review cursor. The
    // editor has no caret yet when edit mode starts, so the cursor's line is the anchor then.
    const caret = fileEdit ? readCaretAnchor(diffRoot()) : undefined;
    if (caret) return caret;
    // Selection may already name the next row while the old fold layout is mounted.
    // Preserve that row, not whichever row Pierre happens to find near the center.
    // The spring targets the old layout. Retry navigation after Pierre restores
    // its anchor, even if the new cursor is already painted outside the viewport.
    if (cursorScroll.cancel() === "navigation") cursorScroll.rescroll();
    const location = latestNav.current.request ?? latestNav.current.cursor;
    return readLineAnchor(diffRoot(), diff, location);
  });
  /** `DiffSurface` forwards Pierre's `onPostRender` here, including after a virtual scroll. */
  const onRender = useStableCallback<
    Parameters<NonNullable<FileDiffOptions<undefined, undefined>["onPostRender"]>>,
    void
  >((node, instance, phase) => {
    if (phase !== "unmount") {
      renderedFile.current = file;
      activeDiff.current = instance.fileDiff ?? file;
      pendingLayoutRender.current = false;
      if (instance instanceof VirtualizedFileDiff) diffInstance.current = instance;
      syncReviewedStyle(node);
      highlightMovedLines(node, file);
      syncApprovalEditsInDOM(node, approvalEdits);
      syncLineComments(
        node,
        file,
        comments?.inlineThreads ?? [],
        comments?.onOpen ? openLineComments : undefined,
      );
      paintFileSearch(node, fileSearch.query);
      // Pierre restores its scroll anchor after onPostRender. Reveal only after
      // that pass, or its old anchor would undo an offscreen navigation target.
      const rendered = file;
      queueMicrotask(() => {
        if (!node.isConnected || renderedFile.current !== rendered) return;
        // A cursor remap can commit before this microtask; use its latest position.
        finishRender();
      });
    }
  });
  const loadDiffContents = useStableCallback(loadContext);
  const loadSearchContents = useStableCallback(sources.fetchSource);

  useLayoutEffect(() => {
    // Seed the source request before the first rendered row can overwrite the saved cursor.
    const target = files[opening.fileIndex];
    const held = props.liveEditAnchor?.current;
    if (props.liveEditAnchor) props.liveEditAnchor.current = undefined;
    if (props.focus) return;
    // Restore the review cursor to the edited line only if the new patch still includes it.
    if (held?.path === target.name) {
      const line: ReviewLine = { path: target.name, line: held.line, side: "RIGHT" };
      if (rowOf(target, line) !== undefined) return goToCode(line, held.offset);
    }
    if (opening.line) goToCode(opening.line);
  }, []);

  useEffect(
    () => () => {
      if (filePaintFrame.current !== undefined) cancelAnimationFrame(filePaintFrame.current);
    },
    [],
  );

  useLayoutEffect(() => {
    const container = diffContainer(viewport.current);
    if (container) syncReviewedStyle(container);
  }, [reviewedCSS, followUps.items, file, currentHunkIndex, hunkReviewed]);

  // Approval data can change without Pierre rendering. Update the mounted rows.
  useLayoutEffect(() => {
    const container = diffContainer(viewport.current);
    if (container) syncApprovalEditsInDOM(container, approvalEdits);
    return () => {
      CSS.highlights.delete("biff-approval");
    };
  }, [approvalEdits, file]);

  /** Include layout-effect updates as well as the renderer's post-processing callback. */
  function syncReviewedStyle(container: HTMLElement) {
    updateReviewedStyle(container);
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
    // Only changed rows get the bar. I.e. with starts [3, 10], the first hunk stops
    // before row 10 even if both hunks belong to one uninterrupted block of additions.
    // The final hunk includes every remaining changed row.
    const start = starts[currentHunkIndex];
    const next = starts[currentHunkIndex + 1] ?? Infinity;
    for (const gutter of root.querySelectorAll<HTMLElement>("[data-gutter] > [data-line-index]")) {
      const row = rowLineIndex(gutter);
      if (row >= start && row < next && gutter.dataset.lineType?.startsWith("change-")) {
        gutter.dataset.biffHunkFocus = hunkReviewed ? "reviewed" : "unreviewed";
      } else {
        delete gutter.dataset.biffHunkFocus;
      }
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

  useEffect(() => () => fileSlide.current?.slide.cancel(), []);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(0), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  /** Reveal only a rendered, classified pane; slow or failed source lookups cannot flash raw imports. */
  function finishImportPreparation() {
    if (!sourceReady || renderedFile.current !== file || cursorScroll.pending()) return;
    // Symbols start indexing once the first ready file has had a chance to paint, so indexing
    // doesn't compete with it. Two frames give the browser a paint opportunity without forcing
    // another layout read.
    if (props.symbolSource && !symbolsPainted && filePaintFrame.current === undefined)
      filePaintFrame.current = requestAnimationFrame(() => {
        filePaintFrame.current = requestAnimationFrame(() => {
          filePaintFrame.current = undefined;
          setSymbolsPainted(true);
        });
      });
    preparedFile.current = file;
    stage.current?.removeAttribute("data-imports-pending");
    stage.current?.setAttribute("aria-busy", "false");
    if (viewport.current) {
      viewport.current.inert = false;
      viewport.current.removeAttribute("aria-hidden");
    }
    if (fileSlide.current?.file === file) fileSlide.current!.slide.play();
  }

  /** Hunk navigation skips folded import stanzas instead of stopping inside them. */
  function moveToHunk(direction: 1 | -1) {
    navigateTo(moveHunk(latestNav.current, structure, direction));
  }

  /** Space and Approve show the completion and advance without waiting for the save. */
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

  /**
   * Approve the current hunk and advance, or take back its approval, from the touch controls.
   *
   * When the hunk is off screen, this only scrolls to it.
   */
  function toggleHunkApproval() {
    if (!currentHunk || !viewport.current) return;
    // `data-biff-hunk-focus` marks the current hunk's changed lines. They can all be off screen when
    // the reader scrolled past them, or tapped Approve twice before the next hunk scrolled into view.
    // This tap then only shows the hunk, so the reader sees it before they approve it.
    if (!diffRowsOnScreen(viewport.current, "[data-biff-hunk-focus]").length)
      navigateTo(goToHunk(latestNav.current, structure, currentHunk));
    else if (hunkReviewed) progress.save(currentHunk, false);
    else completeHunk();
  }

  /**
   * Open or close the folds of deleted lines near the cursor, from the touch controls.
   *
   * Unlike the `d` key, this also closes the fold that contains the cursor. The key leaves that
   * fold open, so the cursor's line stays readable. On a touch screen, scrolling or a tap on the fold
   * can put the cursor there. The reader then expects `d` to close the fold.
   */
  function tapDeletions() {
    const cursor = nav.cursor;
    if (cursor && deletions.folds.some((fold) => foldContains(fold, cursor))) {
      // `revealedDeletions` always opens the fold that contains the cursor, so that fold would stay
      // open after the tap. First move the cursor to the nearest line that stays visible once every
      // deletion fold closes. Prefer a line below, because the replacement comes after the deleted
      // lines. Look above only when the file has no readable line below.
      const closed = deletionFolds(activeDiff.current, folds.currentImportGroups());
      const row = readableRowBeside(1, closed) ?? readableRowBeside(-1, closed);
      if (row !== undefined) selectLine(row, "follow");
    }
    update((current) => updateReveal(current, { deletions: !deletions.shown }));
  }

  /**
   * Make a touch control wait for the file, as `viewerKeyCommand` does for the keys.
   *
   * After a file switch, the viewport shows the previous file's rows until the open file renders. A
   * tap would then approve or comment on the wrong code. While the editor loads, the rows are about
   * to become editable.
   */
  function whenFileReady<Args extends unknown[]>(run: (...args: Args) => void) {
    return (...args: Args) => {
      if (preparedFile.current === file && !editing.loading) run(...args);
    };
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

  /** Go to the next or previous follow-up, in file and line order, wrapping around the review. */
  function moveFollowUp(direction: 1 | -1) {
    const target = followUpStep(latestNav.current, structure, direction);
    if (target) showFollowUp(target.item);
  }

  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("followUp");
    if (
      !requested ||
      opening.line ||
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
    if (opening.routeFile !== undefined && target?.fileIndex !== index) return;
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
    const slide = prepareFileSlide(viewport.current!, fileIndex > index ? 1 : -1);
    if (slide) fileSlide.current = { file: files[fileIndex], slide };
  }

  /** Context expansion can unmount the selected row; reveal its source coordinate after rendering. */
  function anchorUnmodified() {
    cursorScroll.cancel();
    update((current) => anchorContext(current, structure));
    pendingLayoutRender.current = true;
  }

  /** File selection starts at its first hunk, independently of keyboard navigation. */
  function selectFile(fileIndex: number, animate = true) {
    cursorScroll.cancel();
    if (animate) slideToFile(fileIndex);
    releaseRevealKeys();
    update((current) => openFile(current, structure, fileIndex));
  }

  /** Open a file the reader chose, and record the move in browser history so Back returns. */
  function jumpToFile(fileIndex: number) {
    navigation.jump(fileTarget(structure, fileIndex), here(latestNav.current, structure));
    selectFile(fileIndex);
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
    const target = line ? { path: files[fileIndex].name, line } : fileTarget(structure, fileIndex);
    navigation.jump(target, searchOrigin.current ?? here(latestNav.current, structure));
    selectSearchResult(fileIndex, line);
  }

  /** Capture the origin before a reopened search can focus and preview its saved result. */
  function openReviewSearch() {
    if (!searchOpen) searchOrigin.current = here(latestNav.current, structure);
    setSearchOpen(true);
  }

  /** Search uses source coordinates so folded and hydrated rows remain addressable. */
  function selectSearchResult(fileIndex: number, line?: ReviewLine & { hidden?: boolean }) {
    selectFile(fileIndex);
    if (line) update((current) => requestLine(current, line, Boolean(line.hidden)));
  }

  /** Slash-search replaces review search rather than stacking on it. */
  function openFileSearch() {
    fileSearch.start();
    setSearchOpen(false);
  }

  /** Reveal a match using source coordinates, preserving this file's existing reveal state. */
  function selectFileSearchResult(match: FileSearchMatch) {
    navigation.jump({ path: file.name, line: match }, here(latestNav.current, structure));
    update((current) => countNavigation(requestLine(current, match, Boolean(match.hidden))));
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
    cursorScroll.cancel();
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
      location: nav.cursor,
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
    navigation.jump(
      { path: files[fileIndex].name, line: closest },
      here(latestNav.current, structure),
    );
    selectSearchResult(fileIndex, closest);
    viewport.current?.focus({ preventScroll: true });
  }

  /**
   * Forget held reveal keys, an unfinished `r` sequence, and a pending context layout when the
   * file changes.
   */
  function releaseRevealKeys() {
    deletionPress.current = false;
    unmodifiedPress.current = false;
    rephrasePendingAt.current = undefined;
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
    if (fileChanged) cursorScroll.cancel();
    slideToFile(next.fileIndex);
    if (fileChanged) releaseRevealKeys();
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
      reviewed: files.map((entry) => reviewedPaths.has(entry.name)),
      hunks: reviewableHunks,
      routeFile: opening.routeFile === undefined ? undefined : index,
      needsReview: (entry) => !progress.reviewed(entry),
    });
    if (!stop) return;
    const fileIndex = stop.fileIndex;
    const hunk = stop.hunk;
    if (fileIndex === index && (!hunk || cursorRow(nav, structure) === hunk.selected)) return;
    if (fileIndex !== index) selectFile(fileIndex, false);
    if (hunk) update((current) => placeAtHunk(current, structure, hunk));
  }, [files, progress, alias, props.focus]);

  /** Approve the current file and open the next one, without waiting for the save. */
  function markViewedAndMove() {
    // `saveFile` returns true as soon as it starts the save, so the next file opens right away. It
    // returns false, and approves nothing, while Biff is still loading the review's earlier approvals
    // or identifying its hunks. Stay on this file then, so the reader can see it isn't approved.
    if (!progress.saveFile(index, true)) return;
    if (index + 1 < files.length) selectFile(index + 1);
  }

  /** File state is derived from text hunks and explicit non-text review units. */
  function isFileReviewed(fileIndex: number): boolean {
    const entry = files[fileIndex];
    const hunks = reviewableHunks.filter((hunk) => hunk.fileIndex === fileIndex);
    return fileReviewed(
      entry.name,
      [...hunks, ...progress.metadata.filter((unit) => unit.path === entry.name)],
      progress.reviewed,
    );
  }

  /** Step through readable rows, skipping collapsed deletion strips. */
  function moveLine(direction: 1 | -1) {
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
      const row = readableRowBeside(direction, resolveFoldedRanges(activeDiff.current));
      if (row !== undefined) selectLine(row, "follow");
      return;
    }

    selectLine(rowLineIndex(target), "follow");
  }

  /**
   * Find the next readable row above or below the cursor, given which folds are open.
   *
   * Returns undefined when the cursor has no row, or at the file's edge.
   */
  function readableRowBeside(
    direction: 1 | -1,
    foldedRanges: readonly FoldedRange[],
  ): number | undefined {
    const from = cursorRow(nav, structure);
    if (from === undefined) return;
    return nextReadableRow(activeDiff.current, from, direction, {
      foldedRanges,
      importGroups: folds.currentImportGroups(),
      expanded,
      renderable: (line) => Boolean(diffInstance.current?.isLineRenderable(line)),
    });
  }

  /** Move the cursor to a row, for clicks, line navigation and touch scrolling. */
  function selectLine(row: number, mode: ScrollMode) {
    if (mode === "none") cursorScroll.cancel();
    update((current) => selectRow(current, structure, row, mode));
  }

  /** Include scroll/layout work from layout effects, which can run after onPostRender returns. */
  function scrollToHunk() {
    scrollToHunkNow();
  }

  /**
   * Use rendered row positions because wrapping and collapsed deletions change heights.
   *
   * This runs after Pierre renders, and from an effect when navigation, the file or the shown
   * context changes. Most early returns wait for one of those later calls: the right file, source
   * or layout is not mounted yet, or a newer navigation hasn't rendered.
   * The steps are: wait until ready, let `resolve` settle the cursor (resume, requested line,
   * folded import), then mark the cursor's row and scroll to it if a scroll is pending.
   */
  function scrollToHunkNow() {
    if (!viewport.current) return;
    // A newer navigation is waiting to render, and its effect will land back here.
    if (latestNav.current !== nav) return;
    // File switches can run effects before Pierre replaces the previous file's rows.
    if (renderedFile.current !== file || activeDiff.current.name !== file.name) return;
    // Asynchronous context expansion can leave the previous source layout mounted.
    if (pendingLayoutRender.current) return;
    // Wait for full source while it may still fold imports and move rows.
    // A failed lookup stops waiting and shows the patch as it is.
    if (needsImportSource && !sources.contentsOf(file) && !sources.failed(file)) return;
    // The file has no hunks, such as a mode-only change: show its top.
    if (!nav.cursor) {
      cursorScroll.showTop();
      return;
    }
    // Pierre has not rendered this file's rows yet.
    const root = diffRoot();
    if (!root) return;
    // Settle the cursor. A changed navigation renders again and lands back here.
    const resolution = resolve(nav, structure, cursorScroll.firstShow(file));
    if (resolution.error) setError(resolution.error);
    if (resolution.expandImport) {
      folds.setImportExpanded(resolution.expandImport, true);
      return;
    }
    if (resolution.wait) return;
    if (resolution.nav !== nav) {
      update(() => resolution.nav);
      return;
    }
    // The cursor sits inside a folded import group with no code after it.
    if (resolution.hidden) {
      cursorScroll.showWithoutCursor(file);
      return;
    }
    const location = nav.cursor;
    if (!cursorScroll.show(file, cursorRow(nav, structure), location)) return;
    navigation.showed(location);
    const hunk = focusedHunk(file, progress.hunks, location);
    if (hunk) history.see(hunk);
  }

  useEffect(() => {
    scrollToHunk();
    finishImportPreparation();
  }, [file, nav, progress.ready, reconciliation.complete]);

  useEffect(() => {
    const container = diffContainer(viewport.current);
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
  function goToCode(location: CodeLocation, offset?: number) {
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
      update((current) => requestLine(current, line, !included, offset));
    }
    setFileCommentsOpen(false);
    requestAnimationFrame(() => viewport.current?.focus({ preventScroll: true }));
  }

  /** Notify the review when File comments opens or closes, including a jump back to code. */
  function setFileCommentsOpen(open: boolean) {
    comments?.onFileCommentsChange?.(open);
    showFileComments(open);
  }

  useEffect(() => {
    // While editing, a click belongs to the editor: selecting a row here would take its focus.
    if (!viewport.current || fileEdit) return;
    return installClickSelection(
      viewport.current,
      (lineIndex) => {
        selectLine(lineIndex, "none");
      },
      openDeletion,
    );
  }, [file, fileEdit]);

  /**
   * Put the cursor on a clicked strip's first deleted line, which opens that strip.
   *
   * It looks the line up in the rendered diff, because full source shifts the strip's row.
   */
  const openDeletion = useStableCallback((foldId: string) => {
    const diff = activeDiff.current;
    const row = rowOf(diff, { path: diff.name, side: "LEFT", line: deletionFoldLine(foldId) });
    if (row !== undefined) selectLine(row, "none");
  });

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
      origin ? { path: origin.path, line: origin } : here(latestNav.current, structure),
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
    tests: Boolean(props.symbolSource && testLanguage(file.name)),
    comments: Boolean(comments?.onOpen),
    historicalHunks: Boolean(props.historical) && historicalHunkCount > 0,
    closable: Boolean(frozen || historical || fileSearchOpen),
    edit: Boolean(props.beginFileEdit),
  };
  const shortcuts = viewerShortcutList(features);
  // Each command does its own work; viewerKeyCommand decides which one a key press means.
  const keyCommands: Record<ViewerKeyCommand, (event: KeyboardEvent) => void> = {
    findTest: once(() => setTestPickerOpen(true)),
    findSymbol: always(() => {
      setSearchOpen(false);
      setSymbolPicker({});
    }),
    pickFile: always(() => {
      setSearchOpen(false);
      setFilePicker("search");
    }),
    searchReview: always(openReviewSearch),
    closeFollowUps: always(() => setFollowUpsOpen(false)),
    searchFile: always(openFileSearch),
    closeFileSearch: always(closeFileSearch),
    closeReference: always(closeFrozen),
    freezeLine: once(freezeLine),
    editFile: once(() => void editing.start()),
    copyLine: once(() => void yankLine()),
    flagFollowUp: once(followUpHunk),
    nextFollowUp: once(() => moveFollowUp(1)),
    previousFollowUp: once(() => moveFollowUp(-1)),
    completeHunk: once(() => completeHunk(false)),
    completeMatching: once(() => completeHunk(true)),
    openFileComments: once(() => setFileCommentsOpen(true)),
    openLineComments: once(commentOnFocusedLine),
    rephrase: startRephrase,
    rephraseLine: (event) => rephraseFocusedLine(event, "line"),
    rephraseSentence: (event) => rephraseFocusedLine(event, "sentence"),
    rephraseComment: (event) => rephraseFocusedLine(event, "comment"),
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
    markFileReviewed: once(markViewedAndMove),
    previousFile: always(() => moveFile(-1)),
    nextFile: always(() => moveFile(1)),
  };

  /** Run the viewer's shortcuts, leaving native controls and text selection shortcuts alone. */
  const onKeyDown = useStableCallback((event: KeyboardEvent) => {
    const origin = event.composedPath()[0];
    const rephrasePending =
      rephrasePendingAt.current !== undefined &&
      performance.now() - rephrasePendingAt.current < 1000;
    if (!event.repeat) rephrasePendingAt.current = undefined;
    const command = viewerKeyCommand(event, {
      ...features,
      pickerOpen: Boolean(
        filePicker || fileCommentsOpen || lineThreadPicker || symbolPicker || testPickerOpen,
      ),
      searchOpen,
      followUpsOpen,
      editing: editing.loading || Boolean(fileEdit),
      fileSearchOpen,
      referenceOpen: Boolean(frozen || historical),
      overlays: {
        comment: Boolean(document.querySelector("[data-comment-overlay]")),
        popover: Boolean(document.querySelector("[popover]:popover-open")),
        dialog: Boolean(document.querySelector("dialog[open]")),
        ariaDialog: Boolean(document.querySelector('[role="dialog"]:not([popover])')),
      },
      filePrepared: preparedFile.current === file,
      matched: matchesShortcut(event, shortcuts, rephrasePending ? "r" : undefined),
      fromButton: origin instanceof Element && Boolean(origin.closest("button")),
      canExpandUnmodified: !file.isPartial || Boolean(props.loadDiffFiles),
      rephrasePending,
    });
    if (command) keyCommands[command](event);
  });

  // Register again after every render, even though `onKeyDown` never changes. Window listeners run in
  // registration order, and the shell's go-to sequences also use n and r. Registering again keeps the
  // viewer's listener after any listener that mounted or registered again since the last render.
  useEffect(() => {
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

    /** Cancel a pending `r` sequence when the reader clicks or moves focus away. */
    function clearRephraseSequence() {
      rephrasePendingAt.current = undefined;
    }

    /** A lost keyup must not leave temporary deletions stuck open. */
    function endDeletionPeek() {
      clearRephraseSequence();
      cursorScroll.cancel();
      if (unmodifiedPress.current) {
        unmodifiedPress.current = false;
        if (!reveal.unmodified) anchorUnmodified();
        update((current) => updateReveal(current, { unmodifiedPeek: false }));
      }
      if (!deletionPress.current) return;
      deletionPress.current = false;
      update((current) => updateReveal(current, { deletionPeek: false }));
    }

    // React can show a new render before it runs this effect. `onKeyDown` is a stable callback, so the
    // listener from the previous render already runs the new render's code. I.e. the reader sees the
    // "File reviewed" button become enabled and presses Shift+L. The previous render's code would
    // still see unloaded progress and ignore the key press.
    const unregister = registerShortcuts(shortcuts, onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", endDeletionPeek);
    window.addEventListener("focusin", clearRephraseSequence);
    window.addEventListener("pointerdown", clearRephraseSequence);
    return () => {
      unregister();
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", endDeletionPeek);
      window.removeEventListener("focusin", clearRephraseSequence);
      window.removeEventListener("pointerdown", clearRephraseSequence);
    };
  });

  /**
   * Open the focused line's threads, or start a comment there.
   *
   * Without a focused line, this does nothing.
   */
  function commentOnFocusedLine() {
    const root = diffRoot();
    const row = root?.querySelector<HTMLElement>("[data-biff-focused]");
    const location = row && lineLocation(file, rowLineIndex(row));
    if (!row || !location) return;
    const gutter = Array.from(
      root!.querySelectorAll<HTMLElement>("[data-gutter] > [data-line-index]"),
    ).find((entry) => entry.dataset.lineIndex === row.dataset.lineIndex);
    const button = gutter?.querySelector<HTMLButtonElement>("[data-biff-comments]");
    // Resume a draft or move a comment even when the gutter opens a thread on either side.
    if (button && !comments?.choosingLine && !comments?.hasLineDraft?.(location)) button.click();
    else comments?.onOpen?.({ line: location, anchor: prepareCommentAnchor(row) });
  }

  /**
   * Rephrase the active text selection immediately, or start the `r` sequence for `s`, `c`, or `l`.
   *
   * Unlike `c`, rephrasing always opens a new thread instead of an existing thread on that line.
   */
  function startRephrase(event: KeyboardEvent) {
    if (comments?.choosingLine) return;
    const root = diffRoot();
    if (!root) return;
    // Use the rendered diff when available so row indices and expanded lines match the DOM selection.
    const diff = activeDiff.current.name === file.name ? activeDiff.current : file;

    let selected;
    try {
      selected = readDiffTextSelection(root, diff);
    } catch (cause) {
      event.preventDefault();
      if (!event.repeat) setError(errorMessage(cause));
      return;
    }

    if (selected) {
      const initialBody = rephraseFromSelection(selected.text, diff.name);
      if (!initialBody) return;
      event.preventDefault();
      if (event.repeat) return;
      // Clear the selection so the reader's next `r` starts a sequence instead of reusing this text.
      document.getSelection()?.removeAllRanges();
      comments?.onOpen?.({
        line: selected.location,
        anchor: prepareCommentAnchor(selected.row),
        initialBody,
      });
      return;
    }

    event.preventDefault();
    if (!event.repeat) rephrasePendingAt.current = performance.now();
  }

  /** Start a new rephrase comment from the focused line at the chosen scope. */
  function rephraseFocusedLine(event: KeyboardEvent, scope: RephraseScope) {
    if (comments?.choosingLine) return;
    const root = diffRoot();
    if (!root) return;
    // Use the hydrated diff when available so comments that extend past the hunk stay whole.
    const diff = activeDiff.current.name === file.name ? activeDiff.current : file;
    const row = root.querySelector<HTMLElement>("[data-biff-focused]");
    const location = row && lineLocation(diff, rowLineIndex(row));
    const initialBody = location && rephraseFromLine(diff, location, scope);
    if (!row || !location || !initialBody) return;
    event.preventDefault();
    if (event.repeat) return;
    comments?.onOpen?.({ line: location, anchor: prepareCommentAnchor(row), initialBody });
  }

  /** Jump to the previous or next file, staying put at either end. */
  function moveFile(direction: 1 | -1) {
    const fileIndex = index + direction;
    if (fileIndex >= 0 && fileIndex < files.length) jumpToFile(fileIndex);
  }

  // On a touch screen, these controls go in the bottom bar. Fingers reach them more easily there,
  // and the file names get the full width of the top bar. With a mouse, or while the reader edits,
  // there is no bottom bar (see `TouchControls` below), so the controls sit beside the file names.
  const showTouchControls = touch && !fileEdit;

  // When the open file can't use a control, disable its button or leave its slot empty. Without
  // either, the other icons would move as the reader changes files, so a click could land on the
  // wrong one.
  const fileTools = (
    <FileTools>
      {/* Few files have historical hunks, so leave this slot empty for the others instead of showing
          a disabled button. It comes first, so its gap is at the edge of the row, not between two
          icons. */}
      {props.historical && (
        <span className="file-tool-slot">
          {features.historicalHunks && (
            <button
              onClick={() => openHistorical()}
              title="Historical: previously seen hunks that are no longer current in this file (H)"
              aria-label={`Historical (${historicalHunkCount})`}
              aria-pressed={Boolean(historical)}
            >
              <FileToolbarIcon icon="historical" />
              <span className="file-tool-count">{historicalHunkCount}</span>
            </button>
          )}
        </span>
      )}
      <button
        onClick={openReviewSearch}
        title="Find: files and symbols (Ctrl/Cmd+F)"
        aria-label="Find in review"
      >
        <FileToolbarIcon icon="find" />
      </button>
      {features.symbols && (
        <button
          onClick={() => setSymbolPicker({})}
          title="Symbols: find declarations in this review (Ctrl/Cmd+O)"
          aria-label="Symbols"
        >
          <FileToolbarIcon icon="symbols" />
        </button>
      )}
      {/* Biff finds tests only in some languages (see `testLanguage`). Show this button for every
          file in a review with symbols, and disable it for the other languages. */}
      {features.symbols && (
        <button
          onClick={() => setTestPickerOpen(true)}
          disabled={!features.tests}
          title={
            features.tests
              ? "Find test in this file (t)"
              : "Find test: Biff can't list tests in this type of file"
          }
          aria-label="Find test"
        >
          <FileToolbarIcon icon="tests" />
        </button>
      )}
      {features.edit && !fileEdit && (
        <button
          onClick={() => void editing.start()}
          disabled={editing.loading || !canEditDiff(file)}
          title="Edit the working copy at the focused line (e)"
          aria-label="Edit file"
        >
          <FileToolbarIcon icon="edit" />
        </button>
      )}
      <button
        onClick={freezeLine}
        title="Freeze: pin the current line in a reference pane (f)"
        aria-label="Freeze"
      >
        <FileToolbarIcon icon="freeze" />
      </button>
      {features.review && (
        <button
          className={followUpTargets.length ? "follow-up-active" : ""}
          onClick={() => setFollowUpsOpen((open) => !open)}
          title="Follow-ups: open the list (N / P step through them)"
          aria-label={`Follow-ups (${followUpTargets.length})`}
        >
          <FileToolbarIcon icon="followUps" />
          {/* Hide a zero count. The flag turns amber when the review has follow-ups. */}
          {followUpTargets.length > 0 && (
            <span className="file-tool-count">{followUpTargets.length}</span>
          )}
        </button>
      )}
      {features.comments && (
        <span className="file-tool-slot">
          <button
            className={unreadThreadCount > 0 ? "file-tool-unread" : ""}
            onClick={() => setFileCommentsOpen(true)}
            title="File comments: threads in this file, with a count of the unread ones (C)"
            aria-label={`File comments (${unreadThreadCount} unread)`}
          >
            <FileToolbarIcon icon="comments" />
            {unreadThreadCount > 0 && <span className="file-tool-count">{unreadThreadCount}</span>}
          </button>
        </span>
      )}
    </FileTools>
  );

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
                reviewedPaths={reviewedPaths}
                unreadThreads={unreadThreadsByFile}
                onSelect={jumpToFile}
                onPickFile={touch ? () => setFilePicker("browse") : undefined}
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
            </div>
            <nav className="file-toolbar" aria-label="File review controls">
              {editing.loading && <span role="status">Opening editor…</span>}
              {editing.error && (
                <span className="error" role="alert">
                  {editing.error}
                </span>
              )}
              {fileEdit && (
                <>
                  <span className="file-editing" role="status">
                    {props.liveEditAnchor ? "Editing" : "Editing working copy (@)"}
                  </span>
                  <button
                    onClick={() => editing.finish()}
                    title="Save: write your edits and return to the review (Ctrl/Cmd+S)"
                    aria-label="Save"
                  >
                    <FileToolbarIcon icon="save" />
                    Save
                  </button>
                  <button
                    onClick={() => editing.finish(true)}
                    title="Discard: leave the file as it is on disk (Escape)"
                    aria-label="Discard"
                  >
                    <FileToolbarIcon icon="discard" />
                  </button>
                </>
              )}
              {followUpIndex >= 0 && (
                <span className="follow-up-active" role="status">
                  Follow-up {followUpIndex + 1} of {followUpTargets.length}
                </span>
              )}
              {!showTouchControls && fileTools}
            </nav>
          </section>

          {fileSearchOpen && (
            <FileSearch
              key={file.name}
              file={file}
              query={fileSearch.query}
              request={fileSearch.request}
              location={nav.cursor}
              loadContents={props.loadDiffFiles ? loadSearchContents : undefined}
              onQueryChange={fileSearch.setQuery}
              onSelect={selectFileSearchResult}
              onClose={closeFileSearch}
            />
          )}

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
                    current={files.find((entry) => entry.name === historical.path)}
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
                data-editor-loading={editing.loading ? "" : undefined}
                onKeyDownCapture={editing.onKeyDown}
                onTouchMove={touchCursor.start}
                onWheel={touchCursor.stop}
                // While the reader edits, the caret marks their place, so leave the cursor alone.
                onScroll={fileEdit ? undefined : touchCursor.follow}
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
                      edit={fileEdit}
                      options={{
                        diffIndicators: "none",
                        // The renderer rejects folded ranges while its rows are editable.
                        resolveFoldedRanges: fileEdit ? undefined : resolveFoldedRanges,
                        getLayoutAnchor,
                        expandUnchanged: reveal.unmodified || reveal.unmodifiedPeek,
                        loadDiffFiles: props.loadDiffFiles ? loadDiffContents : undefined,
                        // Comment previews occupy the row's bottom padding; outline only its source text.
                        unsafeCSS: `${dividerCSS}
              ${editDeletionCSS}
              ${approvalCSS}
              [data-biff-hunk-focus] { position: relative; }
              [data-biff-hunk-focus]::before {
                content: "";
                position: absolute;
                inset: 0 0 0 var(--biff-history-width, 0px);
                pointer-events: none;
                border-inline-start: var(--biff-focus-bar) solid var(--hunk-focus);
              }
              [data-biff-hunk-focus="reviewed"]::before { border-inline-start-color: var(--hunk-focus-reviewed); }
              [data-biff-focused] { opacity: 1; outline: 1px solid #bce99e; outline-offset: -1px; box-shadow: inset var(--biff-focus-bar) 0 #bce99e; }
              [data-biff-focused][data-biff-comment-row] { outline: none; box-shadow: none; }
              [data-biff-focused][data-biff-comment-row]::before { content: ""; position: absolute; inset: 0 0 var(--biff-comment-height); outline: 1px solid #bce99e; outline-offset: -1px; box-shadow: inset var(--biff-focus-bar) 0 #bce99e; pointer-events: none; }
            `,
                        onPostRender: onRender,
                      }}
                    />
                  )}
                </div>
              </main>
            </div>
          </DiffPanes>
          {/* Readers with a mouse usually have a keyboard, so they can press the shortcuts instead.
              While the reader edits, the caret replaces the cursor that these buttons act on. */}
          {showTouchControls && (
            <TouchControls
              fileTools={fileTools}
              deletedLines={
                collapseOld
                  ? {
                      shown: deletions.shown,
                      // Biff folds deleted lines only when added lines replace them. A file that
                      // only adds lines, or only deletes them, has no folds to open.
                      disabled: !deletions.folds.length,
                      onToggle: whenFileReady(tapDeletions),
                    }
                  : undefined
              }
              approval={
                props.review && {
                  approved: Boolean(hunkReviewed),
                  // Some hunks don't need review, such as import changes and lockfiles.
                  disabled:
                    !currentHunk ||
                    !progress.ready ||
                    !sourceReady ||
                    !reviewableHunks.includes(currentHunk),
                  onToggle: whenFileReady(toggleHunkApproval),
                }
              }
              skipsReviewed={structure.progressReady}
              onComment={comments?.onOpen && whenFileReady(commentOnFocusedLine)}
              onMoveHunk={whenFileReady(moveToHunk)}
            />
          )}
        </div>

        {filePicker && (
          <FilePicker
            touch={filePicker === "browse"}
            files={files}
            index={index}
            reviewedPaths={reviewedPaths}
            hunkProgress={props.review ? fileHunkProgress : undefined}
            progressReady={!props.review || progress.ready}
            onSelect={jumpToFile}
            onClose={() => setFilePicker(undefined)}
          />
        )}
        {testPickerOpen && props.symbolSource && (
          <TestPicker
            key={file.name}
            source={props.symbolSource}
            file={file}
            hunks={structure.progressReady ? fileHunks : undefined}
            reviewed={progress.reviewed}
            onSelect={jumpToCode}
            onClose={() => setTestPickerOpen(false)}
          />
        )}
        {symbolPicker && (
          <SymbolPicker
            index={symbols.index}
            candidates={symbolPicker.candidates}
            activityKey={symbols.activityKey}
            onSelect={(symbol) => goToSymbol(symbol, symbolPicker.origin)}
            onClose={() => setSymbolPicker(undefined)}
          />
        )}
        {fileCommentsOpen && (
          <FileComments
            files={files}
            path={file.name}
            threads={commentThreads}
            activityKeys={[
              ...(comments?.activityKeys ?? []),
              alias ? activityKeys.githubComments(alias) : undefined,
            ]}
            returnFocus={viewport.current}
            threadContent={comments?.content}
            activeThreadId={comments?.activeId}
            onRead={comments?.onRead}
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

  /** The shadow root that holds the mounted file's diff rows. */
  function diffRoot() {
    return diffContainer(viewport.current)?.shadowRoot ?? undefined;
  }

  /**
   * Load omitted context while retaining the selected file coordinate.
   *
   * Hydration changes unified indexes, so a saved renderer row index is insufficient.
   */
  async function loadContext() {
    const version = latestNav.current.seq;
    try {
      // Reuse the syntax highlighter's request, keyed by the review file rather than Pierre's original.
      return await sources.fetchSource(file);
    } catch (cause) {
      if (version === latestNav.current.seq) {
        setError(errorMessage(cause));
        update((current) => updateReveal(current, { unmodified: false, unmodifiedPeek: false }));
      }
      throw cause;
    }
  }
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

/** Select the renderer's rows for deleted or added lines, whichever side the changed line is on. */
function changeTypeSelector(line: ReviewLine): string {
  return `[data-line-type="change-${line.side === "LEFT" ? "deletion" : "addition"}"]`;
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
