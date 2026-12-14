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
import { deletionFoldLine } from "../folds/deletionFolds";
import { holdLine, readCaretAnchor, readLineAnchor, takeHeldLine } from "./lineAnchor";
import {
  closestHunkLine,
  closestDiffLine,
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
import { collapsedDeletionCSS, semanticDividerCSS } from "./DiffSurface";
import { useStableCallback } from "../ui/reactHooks";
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
import { DiffSurface, loadDiffEditor } from "./DiffSurface";
import { canEditDiff, canLoadDiffSource, editableDiff } from "./fullSourceDiff";
import { DiffPanes } from "./DiffPanes";
import { FrozenDiff, type FrozenLocation } from "./FrozenDiff";
import { useDiffVirtualizer } from "./useDiffVirtualizer";
import { diffContainer } from "./diffViewport";
import { useCursorScroll } from "./useCursorScroll";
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
import type { ReviewRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { rowLineIndex } from "./diffViewport";
import { errorMessage } from "../../shared/errors";
import { FileToolbarIcon } from "./FileToolbarIcon";

export interface ViewerProps {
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
  /** Check the new side against disk and return a save bound to that exact version. */
  beginFileEdit?: (path: string, original: string) => Promise<(contents: string) => void>;
  /** Only a live diff should show the edit in place. Saved revisions stay pinned. */
  liveDiff?: boolean;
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
  /** Activity keys of the resources that own the threads, so their failures show in file comments. */
  activityKeys?: string[];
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
  // The line the reader was typing on when a saved edit reloaded the review. This viewer opens
  // with the cursor there and the line where it was on screen, instead of centering a saved cursor.
  const [held] = useState(() => takeHeldLine(files[opening.fileIndex]?.name));
  // The scroll that opened the held line. The line keeps its place until the reader navigates.
  const heldScroll = useRef<number>(undefined);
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
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [filePickerOpen, setFilePickerOpen] = useState(false);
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
  const unresolvedThreads = commentThreads.filter((thread) => !thread.resolved);
  const fileThreadCount = unresolvedThreads.filter(
    (thread) => thread.location.path === file.name || thread.location.path === file.prevName,
  ).length;
  const reviewThreadCount = unresolvedThreads.length;

  // The file whose new side the reader is editing in the diff, and the line the caret starts on.
  const [editing, setEditing] = useState<{
    file: FileDiffMetadata;
    line?: number;
    save(contents: string): void;
  }>();
  const [editError, setEditError] = useState("");
  const discardEdit = useRef(false);
  // Where the caret's line was on screen when the reader finished editing.
  const editCaret = useRef<{ line: number; offset: number }>(undefined);
  // Whether the open edit session's text differs from the file it started from.
  const editChanged = useRef<() => boolean>(undefined);
  // An agent can finish the review while the editor loads or while the reader types.
  const canStillEdit = useStableCallback(() => Boolean(props.beginFileEdit));
  // Opening another file or receiving a reloaded diff ends the session, which saves its text.
  const fileEdit = useMemo(
    () =>
      props.beginFileEdit && editing?.file === file
        ? {
            line: editing.line,
            onComplete(path: string, original: string, contents: string) {
              const discard = discardEdit.current;
              const caret = editCaret.current;
              discardEdit.current = false;
              editCaret.current = undefined;
              if (discard || contents === original || !canStillEdit()) return false;
              editing.save(contents);
              // Saving from @- changes @, not the revision the reader is looking at.
              if (!props.liveDiff) return false;
              if (caret) holdLine(path, caret.line, caret.offset);
              return true;
            },
            onAttach: (changed: () => boolean) => {
              editChanged.current = changed;
            },
          }
        : undefined,
    [editing, file, props.liveDiff, props.beginFileEdit, canStillEdit],
  );
  useEffect(() => {
    if (editing && editing.file !== file) setEditing(undefined);
  }, [editing, file]);
  useEffect(() => setEditError(""), [file]);
  // Deleted lines stay collapsed while editing unless the reader had opened them with d.
  const editDeletionCSS =
    fileEdit && collapseOld && !reveal.deletions && !reveal.deletionPeek
      ? collapsedDeletionCSS
      : "";

  const activeDiff = useRef(file.original);
  const cursorScroll = useCursorScroll({
    viewport,
    virtualizer,
    diffInstance,
    activeDiff,
    navigation: latestNav,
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
  // Check the whole file so the gutter stays the same width when a line with both icons scrolls offscreen.
  const sharedGutter = useMemo(
    () =>
      comments?.inlineThreads.some((thread) => {
        const { path, side, line } = thread.location;
        return path === file.name && side === "RIGHT" && approvalEdits?.icons.has(line);
      }),
    [comments?.inlineThreads, file.name, approvalEdits],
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
  const currentHunk = progress.hunks.find(
    (hunk) => hunk.fileIndex === index && hunk.hunkIndex === cursorHunk(nav, structure),
  );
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
      syncApprovalEditsInDOM(node, approvalEdits, sharedGutter);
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
    // A held line outside the patch's hunks would open the unmodified lines to show it.
    const returning =
      held !== undefined &&
      target.hunks.some(
        (section) =>
          held.line >= section.additionStart &&
          held.line < section.additionStart + section.additionCount,
      );
    const start = returning
      ? { path: target.name, line: held.line, side: "RIGHT" as const }
      : opening.line;
    if (start && !props.focus) goToCode(start);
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
  }, [reviewedCSS, followUps.items, file]);

  // Approval data can change without Pierre rendering. Update the mounted rows.
  useLayoutEffect(() => {
    const container = diffContainer(viewport.current);
    if (container) syncApprovalEditsInDOM(container, approvalEdits, sharedGutter);
    return () => {
      CSS.highlights.delete("biff-approval");
    };
  }, [approvalEdits, file, sharedGutter]);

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

  /**
   * Make the open file's new-side lines editable in the diff, with the caret on the focused line.
   *
   * A focused deleted line has no position in the file on disk, so the caret starts on the first
   * visible line instead. The editor needs its own code and the file's full source; if either
   * fails to load, the diff stays read-only.
   */
  async function editFile() {
    if (!props.beginFileEdit || !canEditDiff(file)) return;
    const row = diffRoot()?.querySelector<HTMLElement>("[data-biff-focused]");
    // The rows on screen belong to the rendered diff. With unmodified lines loaded, its row
    // indexes differ from the patch's, and the patch would name a line further down the file.
    const rendered = activeDiff.current.name === file.name ? activeDiff.current : file;
    const location = row ? lineLocation(rendered, rowLineIndex(row)) : undefined;
    const target = file;
    setEditError("");

    try {
      const [source] = await Promise.all([
        canLoadDiffSource(target) ? sources.fetchSource(target) : undefined,
        loadDiffEditor(),
      ]);
      const diff = editableDiff(target.original, source);
      if (diff.isPartial) throw new Error("The full file is unavailable.");
      const save = await props.beginFileEdit(target.name, diff.additionLines.join(""));
      if (latestNav.current.fileIndex !== index || !canStillEdit()) return;
      discardEdit.current = false;
      setEditing({
        file: target,
        line: location?.side === "RIGHT" ? location.line : undefined,
        save,
      });
    } catch (cause) {
      if (latestNav.current.fileIndex === index) setEditError(errorMessage(cause));
    }
  }

  /** End the edit session, which saves its text unless `discard` is set. */
  function finishEditing(discard = false) {
    const caret = readCaretAnchor(diffRoot());
    discardEdit.current = discard;
    editCaret.current = caret?.side === "additions" ? caret : undefined;
    // The review continues at the caret's line, which also anchors the rows Pierre rebuilds now.
    if (editCaret.current) {
      const line = editCaret.current.line;
      update((current) => placeCursor(current, { path: file.name, line, side: "RIGHT" }));
    }
    editChanged.current = undefined;
    setEditing(undefined);
    viewport.current?.focus({ preventScroll: true });
  }

  /** Discard the edit session from Escape, which is easy to press by accident with text changed. */
  function discardEditing() {
    if (editChanged.current?.() && !window.confirm(`Discard your edits to ${file.name}?`)) return;
    finishEditing(true);
  }

  /**
   * Where the held line belongs on screen, while the cursor is on it and the reader hasn't moved.
   *
   * Biff scrolls to the cursor again when its rows resize, with the same scroll `id`. Each of
   * those scrolls puts the line back at its held place rather than centering it.
   */
  function heldOffset(): number | undefined {
    if (!held || nav.cursor?.side !== "RIGHT" || nav.cursor.line !== held.line) return undefined;
    heldScroll.current ??= nav.scroll.id;
    return heldScroll.current === nav.scroll.id ? held.offset : undefined;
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
      const from = cursorRow(nav, structure);
      if (from === undefined) return;
      const diff = activeDiff.current;
      const row = nextReadableRow(diff, from, direction, {
        foldedRanges: resolveFoldedRanges(diff),
        importGroups: folds.currentImportGroups(),
        expanded,
        renderable: (line) => Boolean(diffInstance.current?.isLineRenderable(line)),
      });
      if (row !== undefined) selectLine(row, "follow");
      return;
    }

    selectLine(rowLineIndex(target), "follow");
  }

  /** Move the cursor to a clicked row; the same cursor that keyboard movement uses. */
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
    if (!cursorScroll.show(file, cursorRow(nav, structure), location, heldOffset())) return;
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
      update((current) => requestLine(current, line, !included));
    }
    setFileCommentsOpen(false);
    requestAnimationFrame(() => viewport.current?.focus({ preventScroll: true }));
  }

  /** Notify the review when File comments opens or closes, including a jump back to code. */
  function setFileCommentsOpen(open: boolean) {
    comments?.onFileCommentsChange?.(open);
    showFileComments(open);
  }

  // Mod+S saves and Escape discards, from inside the diff; other panels keep their own Escape.
  useEffect(() => {
    if (!editing) return;
    window.addEventListener("keydown", finishOnKey, true);
    return () => window.removeEventListener("keydown", finishOnKey, true);

    /** The editor's own find field closes on Escape, so a press from an input is left to it. */
    function finishOnKey(event: KeyboardEvent) {
      const path = event.composedPath();
      const mod = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
      const save = mod && event.key.toLowerCase() === "s";
      if (event.isComposing || (!save && event.key !== "Escape")) return;
      if (path[0] instanceof HTMLInputElement || !path.includes(viewport.current!)) return;
      event.preventDefault();
      event.stopPropagation();
      if (save) finishEditing();
      else discardEditing();
    }
  }, [editing]);

  // Keep the line the reader types on in place when an edit adds or removes a row above it, such
  // as the strip for the line's deleted text. Pierre anchors its own full renders; the editor
  // also changes rows in place, without one.
  useEffect(() => {
    const element = viewport.current;
    const container = diffContainer(element);
    if (!editing || !element || !container) return;
    const scroller = element;
    let typed: { line: number; offset: number; at: number } | undefined;
    // The editor adds the row a moment after the key, with or without resizing the container.
    const resized = new ResizeObserver(holdTypedLine);
    const changed = new MutationObserver(holdTypedLine);
    resized.observe(container);
    if (container.shadowRoot)
      changed.observe(container.shadowRoot, { childList: true, subtree: true });
    // `beforeinput` follows the keydown of a key that edits. A key that only moves the caret, or
    // the wheel, scrolls on purpose, and holding the line would undo that scroll.
    window.addEventListener("keydown", forgetTypedLine, true);
    window.addEventListener("wheel", forgetTypedLine, { capture: true, passive: true });
    window.addEventListener("beforeinput", rememberTypedLine, true);
    return () => {
      resized.disconnect();
      changed.disconnect();
      window.removeEventListener("keydown", forgetTypedLine, true);
      window.removeEventListener("wheel", forgetTypedLine, true);
      window.removeEventListener("beforeinput", rememberTypedLine, true);
    };

    /** Stop holding a line once the reader presses another key or scrolls. */
    function forgetTypedLine() {
      typed = undefined;
    }

    /** Record where the caret's line is before the editor applies the edit. */
    function rememberTypedLine() {
      const anchor = readCaretAnchor(diffRoot());
      typed =
        anchor?.side === "additions"
          ? { line: anchor.line, offset: anchor.offset, at: performance.now() }
          : undefined;
    }

    /** Scroll by however far the edit moved that line; a change long after the key is not from it. */
    function holdTypedLine() {
      if (!typed || performance.now() - typed.at > 600) return;
      const row = diffRoot()?.querySelector<HTMLElement>(
        `[data-content] > [data-line="${typed.line}"]:not([data-line-type="change-deletion"])`,
      );
      if (!row) return;
      const top = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      if (Math.abs(top - typed.offset) >= 0.5) scroller.scrollTop += top - typed.offset;
    }
  }, [editing]);

  useEffect(() => {
    // While editing, a click belongs to the editor: selecting a row here would take its focus.
    if (!viewport.current || editing) return;
    return installClickSelection(
      viewport.current,
      (lineIndex) => {
        selectLine(lineIndex, "none");
      },
      openDeletion,
    );
  }, [file, editing]);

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
      setFilePickerOpen(true);
    }),
    searchReview: always(openReviewSearch),
    closeFollowUps: always(() => setFollowUpsOpen(false)),
    searchFile: always(openFileSearch),
    closeFileSearch: always(closeFileSearch),
    closeReference: always(closeFrozen),
    freezeLine: once(freezeLine),
    editFile: once(() => void editFile()),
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
        pickerOpen: Boolean(
          filePickerOpen || fileCommentsOpen || lineThreadPicker || symbolPicker || testPickerOpen,
        ),
        searchOpen,
        followUpsOpen,
        editing: Boolean(editing),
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
    // Moving a draft always selects the row, even if it already has a thread.
    if (button && !comments?.choosingLine) button.click();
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
                reviewedPaths={reviewedPaths}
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
            </div>
            <nav className="file-toolbar" aria-label="File review controls">
              <div className="file-status">
                {/* Icons keep the bar compact; each aria-label keeps the button's full name. */}
                <button
                  onClick={openReviewSearch}
                  title="Find: files and symbols (Ctrl/Cmd+F)"
                  aria-label="Find in review"
                >
                  <FileToolbarIcon icon="find" />
                </button>
                {props.symbolSource && (
                  <button
                    onClick={() => setSymbolPicker({})}
                    title="Symbols: find declarations in this review (Ctrl/Cmd+O)"
                    aria-label="Symbols"
                  >
                    <FileToolbarIcon icon="symbols" />
                  </button>
                )}
                {features.tests && (
                  <button
                    onClick={() => setTestPickerOpen(true)}
                    title="Find test in this file (t)"
                    aria-label="Find test"
                  >
                    <FileToolbarIcon icon="tests" />
                  </button>
                )}
                {props.historical && historicalHunkCount > 0 && (
                  <button
                    onClick={() => openHistorical()}
                    title="Historical: previously seen hunks that are no longer current in this file (H)"
                    aria-label={`Historical (${historicalHunkCount})`}
                    aria-pressed={Boolean(historical)}
                  >
                    <FileToolbarIcon icon="historical" />
                    {historicalHunkCount}
                  </button>
                )}
                {props.beginFileEdit && !fileEdit && (
                  <button
                    onClick={() => void editFile()}
                    disabled={!canEditDiff(file)}
                    title="Edit the working copy at the focused line (e)"
                    aria-label="Edit file"
                  >
                    <FileToolbarIcon icon="edit" />
                  </button>
                )}
                {editError && (
                  <span className="error" role="alert">
                    {editError}
                  </span>
                )}
                {fileEdit && (
                  <>
                    <span className="file-editing" role="status">
                      {props.liveDiff ? "Editing" : "Editing working copy (@)"}
                    </span>
                    <button
                      onClick={() => finishEditing()}
                      title="Save: write your edits and return to the review (Ctrl/Cmd+S)"
                      aria-label="Save"
                    >
                      <FileToolbarIcon icon="save" />
                      Save
                    </button>
                    <button
                      onClick={() => finishEditing(true)}
                      title="Discard: leave the file as it is on disk (Escape)"
                      aria-label="Discard"
                    >
                      <FileToolbarIcon icon="discard" />
                    </button>
                  </>
                )}
                <button
                  onClick={freezeLine}
                  title="Freeze: pin the current line in a reference pane (f)"
                  aria-label="Freeze"
                >
                  <FileToolbarIcon icon="freeze" />
                </button>
                {props.review && (
                  <button
                    className={followUpTargets.length ? "follow-up-active" : ""}
                    onClick={() => setFollowUpsOpen((open) => !open)}
                    title="Follow-ups: open the list (N / P step through them)"
                    aria-label={`Follow-ups (${followUpTargets.length})`}
                  >
                    <FileToolbarIcon icon="followUps" />
                    {/* Zero is noise beside the flag; the amber color already marks when there are some. */}
                    {followUpTargets.length > 0 && followUpTargets.length}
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
                    title="Comments: unresolved threads in this file / the entire review (C)"
                    aria-label={`Comments (${fileThreadCount}/${reviewThreadCount})`}
                  >
                    <FileToolbarIcon icon="comments" />
                    {fileThreadCount}/{reviewThreadCount}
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
                        // The renderer rejects folded ranges while its rows are editable.
                        resolveFoldedRanges: fileEdit ? undefined : resolveFoldedRanges,
                        getLayoutAnchor,
                        expandUnchanged: reveal.unmodified || reveal.unmodifiedPeek,
                        loadDiffFiles: props.loadDiffFiles ? loadDiffContents : undefined,
                        // Comment previews occupy the row's bottom padding; outline only its source text.
                        unsafeCSS: `${dividerCSS}
              ${editDeletionCSS}
              ${approvalCSS}
              [data-biff-focused] { opacity: 1; outline: 1px solid #bce99e; outline-offset: -1px; box-shadow: inset 3px 0 #bce99e; }
              [data-biff-focused][data-biff-comment-row] { outline: none; box-shadow: none; }
              [data-biff-focused][data-biff-comment-row]::before { content: ""; position: absolute; inset: 0 0 var(--biff-comment-height); outline: 1px solid #bce99e; outline-offset: -1px; box-shadow: inset 3px 0 #bce99e; pointer-events: none; }
            `,
                        onPostRender: onRender,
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
            reviewedPaths={reviewedPaths}
            hunkProgress={props.review ? fileHunkProgress : undefined}
            progressReady={!props.review || progress.ready}
            onSelect={jumpToFile}
            onClose={() => setFilePickerOpen(false)}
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
