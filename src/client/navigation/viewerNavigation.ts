import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewLine } from "../../shared/discussions/discussion";
import { isImportOnly, matchesHunk, type RenderedHunk } from "../../shared/diffs/hunkIdentity";
import type { ImportGroup } from "../../shared/diffs/importGroups";
import { followUpKey, type FollowUp } from "../../shared/progress/followUps";
import type { FoldedRange } from "../folds/deletionFolds";
import { firstNonImportHunk, foldedImportAt, importGroupId } from "../folds/importFolds";
import type { FollowUpTarget } from "../progress/FollowUpList";
import { hunkStarts, lineLocation, rowOf } from "./navigation";

/** A file, a hunk in it, and optionally a unified row, which hunk navigation steps between. */
export interface HunkPosition {
  fileIndex: number;
  /** The hunk, counted the way `hunkStarts` counts them. */
  hunkIndex: number;
  /** A unified row in the hunk. Without one, the position is the hunk's first changed row. */
  lineIndex?: number;
}

/** A browser history entry's reading position: a file, and the line in it when there is one. */
export interface ReviewNavigationTarget {
  path: string;
  line?: ReviewLine;
}

/** Which hidden lines the reader has shown in the open file. */
export interface RevealState {
  /** The `d` key or touch control keeps the deletions near the cursor open. */
  deletions: boolean;
  /** Holding Shift+D shows them until the key is released. */
  deletionPeek: boolean;
  /** `u` shows the unmodified lines between hunks. */
  unmodified: boolean;
  /** Holding Shift+U shows them until the key is released. */
  unmodifiedPeek: boolean;
}

/**
 * How the viewport should show the cursor after a transition.
 *
 * - `fileStart`: the file just opened. Its first scroll puts the top of the code below the file
 *   picker, and in a review its first unreviewed hunk becomes the cursor.
 * - `center`: center the cursor's row.
 * - `follow`: keep the row in view as line navigation moves it, without recentering every step.
 * - `none`: leave the viewport where it is, as after a click.
 */
export type ScrollMode = "fileStart" | "center" | "follow" | "none";

/**
 * The viewer's navigation state: where the reader is, and which hidden lines they've shown.
 *
 * Every transition below takes this and returns the next one, reading only the review's structure.
 * A transition returns the same object when nothing changes, so React skips the render.
 */
export interface ViewerNavigation {
  fileIndex: number;
  /**
   * The reading cursor, as a source line in the open file. Source lines survive hydration, which
   * can renumber unified rows. Undefined when the file has no text hunk.
   */
  cursor?: ReviewLine;
  /**
   * A line a search, comment, symbol or URL asked for, which `resolve` hasn't placed yet. It may
   * need full source, or an import group expanded, before the rendered diff shows it.
   */
  request?: ReviewLine;
  /** A new `id` asks the viewport to scroll once, in `mode`; the viewport remembers the last id. */
  scroll: { mode: ScrollMode; id: number; offset?: number };
  reveal: RevealState;
  /** The key of the follow-up the reader opened last, or "" when navigation has moved on. */
  followUp: string;
  /** Counts navigations, so a slow request can tell whether the reader moved after it started. */
  seq: number;
}

/** What transitions read about the review. The viewer builds it again on every render. */
export interface ReviewStructure {
  files: FileDiffMetadata[];
  /**
   * The diff Pierre rendered for a file when it is the open file, which full source can replace;
   * otherwise the file's parsed diff. Read it when called: Pierre can render between React renders.
   */
  rendered(fileIndex: number): FileDiffMetadata;
  /** Whether the viewer can fetch full source, which unmodified lines in a partial patch need. */
  canLoadSource: boolean;
  /** Every text hunk, in review order: by file, then by row. */
  hunks: RenderedHunk[];
  /** True in a review once saved progress has loaded, so hunk navigation skips reviewed hunks. */
  progressReady: boolean;
  reviewed(hunk: RenderedHunk): boolean;
  /** A file's import groups, classified from its full source once that has loaded. */
  importGroups(fileIndex: number): ImportGroup[];
  /** The open file's import groups, read when called from the diff Pierre rendered last. */
  openImportGroups(): ImportGroup[];
  /** The import groups the reader expanded in a file, keyed by "side:line". */
  expandedImports(path: string): ReadonlySet<string>;
  /** The review's follow-ups, in file and line order. */
  followUps: FollowUpTarget[];
}

/** What the viewer does after `resolve`, besides rendering `nav` when it changed. */
export interface Resolution {
  nav: ViewerNavigation;
  /** Wait for another render, because full source for the requested line is still loading. */
  wait?: boolean;
  /** Expand this import group first, because it hides the requested line. */
  expandImport?: string;
  error?: string;
  /** The cursor is in a folded import group with no later code, so show the file without one. */
  hidden?: boolean;
}

/** Every file opens with its deletions and unmodified lines hidden. */
const hidden: RevealState = {
  deletions: false,
  deletionPeek: false,
  unmodified: false,
  unmodifiedPeek: false,
};

/** Start at a file's first hunk, as a newly opened file. */
export function initialNavigation(files: FileDiffMetadata[], fileIndex: number): ViewerNavigation {
  return {
    fileIndex,
    cursor: firstStop(files[fileIndex]),
    scroll: { mode: "fileStart", id: 0 },
    reveal: hidden,
    followUp: "",
    seq: 0,
  };
}

/** The unified row of the cursor in the open file's rendered diff. */
export function cursorRow(nav: ViewerNavigation, structure: ReviewStructure): number | undefined {
  return nav.cursor && rowOf(structure.rendered(nav.fileIndex), nav.cursor);
}

/**
 * The hunk the cursor is in. A row belongs to the last hunk that starts at or above it.
 *
 * Deleted rows belong to their replacement's hunk even though its preferred navigation stop is the
 * first addition, several rows further down. `following` is the first hunk starting below the row,
 * or -1 when none does, which means the last hunk. The max puts rows above the first hunk, and
 * files with no hunks, in hunk 0. I.e. with starts [3, 10, 17], row 12 is hunk 1, row 1 is hunk 0
 * and row 20 is hunk 2.
 */
export function cursorHunk(
  nav: ViewerNavigation,
  structure: ReviewStructure,
  starts = hunkStarts(structure.files[nav.fileIndex], false),
): number {
  const row = cursorRow(nav, structure);
  if (row === undefined) return 0;
  const following = starts.findIndex((start) => start > row);
  return Math.max(0, (following < 0 ? starts.length : following) - 1);
}

/** Open a file at its first hunk, hiding the lines the reader showed in the previous file. */
export function openFile(
  nav: ViewerNavigation,
  structure: ReviewStructure,
  fileIndex: number,
): ViewerNavigation {
  return {
    fileIndex,
    cursor: firstStop(structure.files[fileIndex]),
    scroll: { mode: "fileStart", id: nav.scroll.id + 1 },
    reveal: hidden,
    followUp: "",
    seq: nav.seq + 1,
  };
}

/**
 * Move to a hunk. A move to another file hides the lines the reader showed in this one.
 *
 * Moving to another file's first hunk opens that file at its start. This always returns a new
 * object, even for the current hunk, so the viewer scrolls to it again.
 */
export function goToHunk(
  nav: ViewerNavigation,
  structure: ReviewStructure,
  next: HunkPosition,
): ViewerNavigation {
  const row = next.lineIndex ?? hunkStarts(structure.files[next.fileIndex])[next.hunkIndex];
  const fileChanged = next.fileIndex !== nav.fileIndex;
  return {
    fileIndex: next.fileIndex,
    cursor: row === undefined ? undefined : lineLocation(structure.rendered(next.fileIndex), row),
    scroll: {
      mode: fileChanged && next.hunkIndex === 0 ? "fileStart" : "center",
      id: nav.scroll.id + 1,
    },
    reveal: fileChanged ? hidden : nav.reveal,
    followUp: "",
    seq: nav.seq + 1,
  };
}

/**
 * Move to the next or previous hunk, skipping hunks hidden in folded import groups.
 *
 * In a review with saved progress, this moves to the next unreviewed hunk instead. Outside a
 * review, it stops at either end of the review, centering the cursor again.
 */
export function moveHunk(
  nav: ViewerNavigation,
  structure: ReviewStructure,
  direction: 1 | -1,
): ViewerNavigation {
  if (structure.progressReady) return nextUnreviewed(nav, structure, direction);
  const file = structure.files[nav.fileIndex];
  const groups = structure.openImportGroups();
  const expanded = structure.expandedImports(file.name);
  const starts = hunkStarts(file);
  // `nextHunk` returns `here` itself at either end of the review, which keeps the cursor's row.
  const here = {
    fileIndex: nav.fileIndex,
    hunkIndex: cursorHunk(nav, structure),
    lineIndex: cursorRow(nav, structure),
  };
  let next = nextHunk(structure.files, here, direction);
  if (
    next.fileIndex === nav.fileIndex &&
    foldedImportAt(groups, expanded, starts[next.hunkIndex])
  ) {
    // The next hunk starts inside a folded import group, so look for one with visible code.
    const target = firstNonImportHunk(file, groups, expanded, next.hunkIndex, direction);
    if (target)
      return goToHunk(nav, structure, {
        fileIndex: nav.fileIndex,
        hunkIndex: target.hunkIndex,
        lineIndex: target.index,
      });
    // Hunks hidden by imports at this file's edge must not stop navigation to the next file.
    next = nextHunk(
      structure.files,
      { fileIndex: nav.fileIndex, hunkIndex: direction === 1 ? starts.length - 1 : 0 },
      direction,
    );
    if (next.fileIndex === nav.fileIndex) return nav;
  }
  return goToHunk(nav, structure, next);
}

/**
 * Move to the nearest hunk that still needs review, wrapping around the review.
 *
 * `exclude` holds hunks the reader just completed. Passing any also turns on the reorder in
 * `unreviewedCandidates`, which finishes the current file before later files. I.e. with hunks
 * A1 A2 A3 B1 in files A and B, completing A2 tries A3, then A1, then B1. Returns `nav` when no
 * hunk needs review.
 */
export function nextUnreviewed(
  nav: ViewerNavigation,
  structure: ReviewStructure,
  direction: 1 | -1,
  exclude: RenderedHunk[] = [],
): ViewerNavigation {
  // Count from the cursor's place in the file order, even on a file without hunks.
  const position = { fileIndex: nav.fileIndex, hunkIndex: cursorHunk(nav, structure) };
  const candidates = unreviewedCandidates(structure.hunks, position, direction, exclude.length > 0);
  for (const hunk of candidates) {
    // Skip hunks just completed, already reviewed, or made only of imports.
    if (exclude.includes(hunk) || structure.reviewed(hunk)) continue;
    const file = structure.files[hunk.fileIndex];
    const groups = structure.importGroups(hunk.fileIndex);
    if (isImportOnly(hunk, groups)) continue;
    // `visible` is this hunk's first row outside a folded import group. The check
    // above leaves a row outside every group, so `visible` should land in this
    // hunk; the hunkIndex comparison only guards against a later hunk.
    const expanded = structure.expandedImports(file.name);
    const visible = firstNonImportHunk(file, groups, expanded, hunk.hunkIndex);
    if (!visible || visible.hunkIndex !== hunk.hunkIndex) continue;
    return goToHunk(nav, structure, {
      fileIndex: hunk.fileIndex,
      hunkIndex: hunk.hunkIndex,
      lineIndex: visible.index,
    });
  }
  return nav;
}

/**
 * Put the cursor on a unified row of the open file's rendered diff, as a click or `j` does.
 *
 * This ends any pending request. Returns `nav` when the row has no source line, or when the cursor
 * is already there with the same scroll and no request.
 */
export function selectRow(
  nav: ViewerNavigation,
  structure: ReviewStructure,
  row: number,
  mode: ScrollMode,
): ViewerNavigation {
  const cursor = lineLocation(structure.rendered(nav.fileIndex), row);
  if (!cursor) return nav;
  if (sameLine(nav.cursor, cursor) && !nav.request && nav.scroll.mode === mode) return nav;
  return { ...nav, cursor, request: undefined, scroll: { mode, id: nav.scroll.id + 1 } };
}

/**
 * Put the cursor on a source line of the open file and leave the viewport where it is.
 *
 * The reader stops editing with the caret on this line. The review continues from there, without
 * a scroll back to wherever the cursor was when they started.
 */
export function placeCursor(nav: ViewerNavigation, cursor: ReviewLine): ViewerNavigation {
  return { ...nav, cursor, request: undefined, scroll: { mode: "none", id: nav.scroll.id + 1 } };
}

/**
 * Ask for a source line in the open file, and show the hidden lines it needs.
 *
 * A deleted line needs the nearby deletions open. A line outside the patch's hunks needs the
 * unmodified lines open. `resolve` moves the cursor there once the rendered diff shows the line.
 * After a save, `offset` keeps the edited line that many pixels below the viewport's top.
 * Resize retries share this scroll request; the next navigation replaces it.
 */
export function requestLine(
  nav: ViewerNavigation,
  line: ReviewLine,
  unmodified: boolean,
  offset?: number,
): ViewerNavigation {
  const next = updateReveal(nav, {
    ...(line.side === "LEFT" && { deletions: true }),
    ...(unmodified && { unmodified: true }),
  });
  return { ...next, request: line, scroll: { mode: "center", id: nav.scroll.id + 1, offset } };
}

/**
 * Keep the cursor's line centered while unmodified lines expand or collapse around it.
 *
 * Asking for the cursor's own line makes `resolve` wait until full source has loaded, so the
 * viewport doesn't center a row of the partial layout. A cursor in a folded import group, as in a
 * file whose only edit is an import, has no visible row, so it asks for nothing.
 */
export function anchorContext(nav: ViewerNavigation, structure: ReviewStructure): ViewerNavigation {
  const row = cursorRow(nav, structure);
  const expanded = structure.expandedImports(structure.files[nav.fileIndex].name);
  const folded = row !== undefined && foldedImportAt(structure.openImportGroups(), expanded, row);
  return {
    ...nav,
    request: nav.request ?? (folded ? undefined : nav.cursor),
    scroll: { mode: "center", id: nav.scroll.id + 1 },
  };
}

/** Put the cursor on a hunk's preferred line, as a review opens there. */
export function placeAtHunk(
  nav: ViewerNavigation,
  structure: ReviewStructure,
  hunk: RenderedHunk,
): ViewerNavigation {
  return {
    ...nav,
    fileIndex: hunk.fileIndex,
    cursor: lineLocation(structure.rendered(hunk.fileIndex), hunk.selected),
    request: undefined,
    scroll: { mode: "center", id: nav.scroll.id + 1 },
  };
}

/**
 * Finish the navigation steps that need the rendered diff, before the viewport shows the cursor.
 *
 * The viewer calls this after Pierre renders the open file. The steps run in order, and the first
 * that changes anything returns; the viewer renders the result and calls this again:
 * 1. On a file's first scroll in a review, move the cursor to its first unreviewed hunk.
 * 2. Place a requested line. Wait while full source loads, expand an import group that hides it,
 *    or report that the diff doesn't include it.
 * 3. Move a cursor out of a folded import group, or report that no code is left to show.
 *
 * `firstShow` is true until the viewport first scrolls to this file.
 */
export function resolve(
  nav: ViewerNavigation,
  structure: ReviewStructure,
  firstShow: boolean,
): Resolution {
  // Explicit comment/search targets win over resuming at an unreviewed hunk.
  if (!nav.request && nav.scroll.mode === "fileStart" && firstShow) {
    const resumed = resumeAtFileStart(nav, structure);
    if (resumed !== nav) return { nav: resumed };
  }

  const request = nav.request;
  if (request) {
    const rendered = structure.rendered(nav.fileIndex);
    // Unmodified lines were requested, but full source is still loading.
    const unmodified = nav.reveal.unmodified || nav.reveal.unmodifiedPeek;
    if (unmodified && rendered.isPartial && structure.canLoadSource) return { nav, wait: true };
    // The line is inside a folded import group; expanding it renders again.
    const expanded = structure.expandedImports(structure.files[nav.fileIndex].name);
    const group = structure
      .openImportGroups()
      .find(
        (entry) =>
          entry.keys.includes(`${request.side}:${request.line}`) &&
          !entry.keys.some((key) => expanded.has(key)),
      );
    if (group) return { nav, expandImport: importGroupId(group) };
    // When the rendered diff has a row for the line, it becomes the cursor. Otherwise the diff
    // doesn't include it.
    const row = rowOf(rendered, request);
    if (row === undefined)
      return {
        nav: { ...nav, request: undefined },
        error: "That line is outside the context included in this diff.",
      };
    return { nav: { ...nav, cursor: lineLocation(rendered, row), request: undefined } };
  }

  const unfolded = leaveFoldedImport(nav, structure);
  return unfolded ? { nav: unfolded } : { nav, hidden: true };
}

/**
 * Find the next readable row from `from`, for line navigation past the mounted rows.
 *
 * A readable row has a source line, is outside folded import groups and collapsed deletion strips,
 * and Pierre can render it. Returns undefined at the file's edge.
 */
export function nextReadableRow(
  diff: FileDiffMetadata,
  from: number,
  direction: 1 | -1,
  options: {
    /** The folds Pierre renders for `diff`, including deletion strips. */
    foldedRanges: readonly FoldedRange[];
    importGroups: ImportGroup[];
    expanded: ReadonlySet<string>;
    /** Whether Pierre can render a new-side line in its current layout. */
    renderable(line: number): boolean;
  },
): number | undefined {
  const hiddenDeletions = options.foldedRanges.filter(
    (range) => range.kind === "deletion" && !range.expanded,
  );
  for (
    let candidate = from + direction;
    candidate >= 0 && candidate < diff.unifiedLineCount;
    candidate += direction
  ) {
    // Skip rows without source (omitted lines in a partial patch) and folded imports.
    const location = lineLocation(diff, candidate);
    if (!location || foldedImportAt(options.importGroups, options.expanded, candidate)) continue;
    // Jump to the far edge of a collapsed deletion strip. The loop's step then
    // moves one past it. I.e. moving down into a fold at rows 20–24 sets
    // `candidate` to 24, and the next row tried is 25.
    const hiddenDeletion = hiddenDeletions.find(
      (range) => candidate >= range.start && candidate <= range.end,
    );
    if (hiddenDeletion) {
      candidate = direction === 1 ? hiddenDeletion.end : hiddenDeletion.start;
      continue;
    }
    // Skip new-side lines Pierre cannot render in the current layout.
    if (location.side === "RIGHT" && !options.renderable(location.line)) continue;
    return candidate;
  }
}

/**
 * When a file opens in a review, move the cursor to its first unreviewed hunk.
 *
 * Hunks whose first changed row sits in a folded import group are skipped. Returns `nav` outside a
 * review, before progress loads, when every hunk is reviewed, or when the cursor is already there.
 */
function resumeAtFileStart(nav: ViewerNavigation, structure: ReviewStructure): ViewerNavigation {
  if (!structure.progressReady) return nav;
  const expanded = structure.expandedImports(structure.files[nav.fileIndex].name);
  const target = structure.hunks.find(
    (hunk) =>
      hunk.fileIndex === nav.fileIndex &&
      !structure.reviewed(hunk) &&
      !foldedImportAt(structure.openImportGroups(), expanded, hunk.selected),
  );
  if (!target) return nav;
  const cursor = lineLocation(structure.rendered(nav.fileIndex), target.selected);
  return sameLine(nav.cursor, cursor) ? nav : { ...nav, cursor };
}

/**
 * Move a cursor out of a folded import group, to the next hunk with visible code.
 *
 * Returns `nav` when the cursor isn't in a folded group. Returns undefined when it is, and no later
 * hunk in the file has visible code, such as in a file whose only edit is an import. The viewer
 * then shows the file's top without a selected line.
 */
export function leaveFoldedImport(
  nav: ViewerNavigation,
  structure: ReviewStructure,
): ViewerNavigation | undefined {
  const file = structure.files[nav.fileIndex];
  const groups = structure.openImportGroups();
  const expanded = structure.expandedImports(file.name);
  const row = cursorRow(nav, structure);
  if (row === undefined || !foldedImportAt(groups, expanded, row)) return nav;
  const next = firstNonImportHunk(file, groups, expanded, cursorHunk(nav, structure));
  if (!next) return;
  // Scroll to the new cursor, keeping how the last navigation asked to scroll.
  const mode = nav.scroll.mode === "none" ? "center" : nav.scroll.mode;
  return {
    ...nav,
    cursor: lineLocation(structure.rendered(nav.fileIndex), next.index),
    scroll: { mode, id: nav.scroll.id + 1 },
  };
}

/** The reader's position for a history entry: a pending request, or else the cursor. */
export function here(nav: ViewerNavigation, structure: ReviewStructure): ReviewNavigationTarget {
  return { path: structure.files[nav.fileIndex].name, line: nav.request ?? nav.cursor };
}

/** A file's history entry, at its first hunk with visible code when it has one. */
export function fileTarget(structure: ReviewStructure, fileIndex: number): ReviewNavigationTarget {
  const file = structure.files[fileIndex];
  const first = firstNonImportHunk(file, structure.importGroups(fileIndex), new Set(), 0);
  return { path: file.name, line: lineLocation(file, first?.index ?? hunkStarts(file)[0]) };
}

/** Show or hide hidden lines in the open file. */
export function updateReveal(
  nav: ViewerNavigation,
  change: Partial<RevealState>,
): ViewerNavigation {
  const reveal = { ...nav.reveal, ...change };
  const changed = (Object.keys(reveal) as (keyof RevealState)[]).some(
    (key) => reveal[key] !== nav.reveal[key],
  );
  return changed ? { ...nav, reveal } : nav;
}

/** Count a navigation that keeps the position, so requests from before it are ignored. */
export function countNavigation(nav: ViewerNavigation): ViewerNavigation {
  return { ...nav, seq: nav.seq + 1 };
}

/**
 * Open a follow-up. A hunk follow-up moves to its hunk; a thread follow-up is only selected.
 *
 * The follow-up stays selected even when its hunk is no longer in the diff.
 */
export function openFollowUp(
  nav: ViewerNavigation,
  structure: ReviewStructure,
  item: FollowUp,
): ViewerNavigation {
  const hunk =
    item.type === "hunk" ? structure.hunks.find((entry) => matchesHunk(item, entry)) : undefined;
  const moved = hunk
    ? goToHunk(nav, structure, {
        fileIndex: hunk.fileIndex,
        hunkIndex: hunk.hunkIndex,
        lineIndex: hunk.selected,
      })
    : nav;
  return { ...moved, followUp: followUpKey(item) };
}

/**
 * Find the follow-up that N or P opens, wrapping across the review in file and line order.
 *
 * `structure.followUps` is sorted by file index, then line. I.e. with targets at a.ts:5, a.ts:40
 * and b.ts:2 and nothing selected, Next from a.ts:10 opens a.ts:40 and Previous opens a.ts:5.
 * With b.ts:2 selected, Next wraps to a.ts:5. Returns undefined when the review has none.
 */
export function followUpStep(
  nav: ViewerNavigation,
  structure: ReviewStructure,
  direction: 1 | -1,
): FollowUpTarget | undefined {
  const targets = structure.followUps;
  if (!targets.length) return;
  // The selected follow-up's position, or -1 when none is selected.
  let next = targets.findIndex((target) => followUpKey(target.item) === nav.followUp);
  if (next < 0) {
    // Nothing selected: start from the cursor. A file without a cursor counts as line 0.
    const line = nav.cursor?.line ?? 0;
    const fileIndex = nav.fileIndex;
    // Forward: the first target after the cursor, or -1 if none.
    // Backward: `reduce` keeps the last target before the cursor, or -1 if none.
    next =
      direction === 1
        ? targets.findIndex(
            (target) =>
              target.fileIndex > fileIndex ||
              (target.fileIndex === fileIndex && target.line > line),
          )
        : targets.reduce(
            (found, target, candidate) =>
              target.fileIndex < fileIndex || (target.fileIndex === fileIndex && target.line < line)
                ? candidate
                : found,
            -1,
          );
    // Nothing lies that way, so wrap to the first or last target.
    if (next < 0) next = direction === 1 ? 0 : targets.length - 1;
  }
  // Step from the selection and wrap. Adding the length keeps -1 positive:
  // with 3 targets, Previous from 0 gives (0 - 1 + 3) % 3 = 2.
  else next = (next + direction + targets.length) % targets.length;
  return targets[next];
}

/** Move through hunks across files, stopping at the ends of the review. */
export function nextHunk(
  files: FileDiffMetadata[],
  current: HunkPosition,
  direction: 1 | -1,
): HunkPosition {
  const hunkIndex = current.hunkIndex + direction;
  if (hunkIndex >= 0 && hunkIndex < hunkStarts(files[current.fileIndex]).length) {
    return { fileIndex: current.fileIndex, hunkIndex };
  }

  // Binary or mode-only changes have no text hunks; they remain in the file picker.
  for (
    let fileIndex = current.fileIndex + direction;
    fileIndex >= 0 && fileIndex < files.length;
    fileIndex += direction
  ) {
    const count = hunkStarts(files[fileIndex]).length;
    if (count > 0) return { fileIndex, hunkIndex: direction === 1 ? 0 : count - 1 };
  }
  return current;
}

/**
 * Order the hunks that next/previous unreviewed navigation tries, nearest first.
 *
 * Hunks are compared with the cursor's position in review order: file index, then
 * hunk index. The cursor doesn't need to be on a hunk, so a file without hunks
 * (such as a mode-only change) still counts from its place in the file order.
 * Navigation wraps: after the nearest hunks in the chosen direction, it continues from
 * the other end of the review, so unreviewed work anywhere is reachable.
 *
 * After a completion (`completed` is true, going forward), this file's earlier hunks
 * are tried before later files, so finishing a hunk doesn't strand earlier work.
 *
 * I.e. on file 8 with hunks in files 2 and 10, forward tries file 10 then file 2, and
 * backward tries file 2 then file 10. With hunks A1 A2 A3 B1, completing A2 tries A3,
 * A1, then B1.
 */
export function unreviewedCandidates<T extends { fileIndex: number; hunkIndex: number }>(
  hunks: readonly T[],
  position: { fileIndex: number; hunkIndex: number },
  direction: 1 | -1,
  completed = false,
): T[] {
  // `hunks` is in review order, so filtering keeps that order.
  const after = hunks.filter((hunk) => compareToPosition(hunk, position) > 0);
  const before = hunks.filter((hunk) => compareToPosition(hunk, position) < 0);
  // Backward: the nearest earlier hunk first, then wrap to the end of the review.
  if (direction === -1) return [...before.reverse(), ...after.reverse()];
  // Forward: the next hunk first, then wrap to the start of the review.
  if (!completed) return [...after, ...before];
  // After a completion: the rest of this file, this file's earlier hunks, later files,
  // then wrap to earlier files.
  return [
    ...after.filter((hunk) => hunk.fileIndex === position.fileIndex),
    ...before.filter((hunk) => hunk.fileIndex === position.fileIndex),
    ...after.filter((hunk) => hunk.fileIndex !== position.fileIndex),
    ...before.filter((hunk) => hunk.fileIndex !== position.fileIndex),
  ];
}

/**
 * Choose where a review opens: its first hunk that still needs review, in reading order.
 *
 * Reviewed files, and files GitHub marks Viewed, are skipped. When the URL names a file, the review
 * stays in that file but can still resume at one of its hunks. A file whose remaining work has no
 * text hunk, such as a binary or a mode change, is chosen without a hunk.
 *
 * I.e. with a.ts reviewed and b.ts's second hunk unreviewed, the review opens at that hunk.
 */
export function initialReviewStop(options: {
  /** Whether each file, in reading order, is already reviewed or Viewed. */
  reviewed: boolean[];
  hunks: RenderedHunk[];
  /** The file the URL names, which is the only one the review may open. */
  routeFile?: number;
  /** Whether a hunk still needs review; import-only hunks do not. */
  needsReview(hunk: RenderedHunk): boolean;
}): { fileIndex: number; hunk?: RenderedHunk } | undefined {
  const pendingFiles = options.reviewed.map(
    (reviewed, fileIndex) =>
      (options.routeFile === undefined || fileIndex === options.routeFile) && !reviewed,
  );
  const hunk = options.hunks.find(
    (entry) => pendingFiles[entry.fileIndex] && options.needsReview(entry),
  );
  const fileIndex = hunk?.fileIndex ?? pendingFiles.findIndex(Boolean);
  return fileIndex < 0 ? undefined : { fileIndex, hunk };
}

/** Source coordinates survive hydration; unchanged context must not mark a nearby hunk seen. */
export function focusedHunk(
  file: FileDiffMetadata,
  hunks: RenderedHunk[],
  location: ReviewLine,
): RenderedHunk | undefined {
  let hunkIndex = 0;
  for (const section of file.hunks) {
    let oldLine = section.deletionStart;
    let newLine = section.additionStart;
    for (const content of section.hunkContent) {
      if (content.type === "context") {
        oldLine += content.lines;
        newLine += content.lines;
        continue;
      }
      const start = location.side === "LEFT" ? oldLine : newLine;
      const count = location.side === "LEFT" ? content.deletions : content.additions;
      if (location.line >= start && location.line < start + count)
        return hunks.find((hunk) => hunk.path === file.name && hunk.hunkIndex === hunkIndex);
      hunkIndex++;
      oldLine += content.deletions;
      newLine += content.additions;
    }
  }
}

/** The first changed row of a file's first hunk, as a source line; undefined without text hunks. */
function firstStop(file: FileDiffMetadata): ReviewLine | undefined {
  const start = hunkStarts(file)[0];
  return start === undefined ? undefined : lineLocation(file, start);
}

/** Whether two source lines are the same line on the same side. */
function sameLine(a: ReviewLine | undefined, b: ReviewLine | undefined): boolean {
  return a?.line === b?.line && a?.side === b?.side;
}

/**
 * Compare a hunk with a review position: negative before it, 0 on it, positive after it.
 *
 * I.e. hunk 3 of file 2 is after file 2, hunk 1, and before file 4, hunk 0.
 */
function compareToPosition(
  hunk: { fileIndex: number; hunkIndex: number },
  position: { fileIndex: number; hunkIndex: number },
): number {
  return hunk.fileIndex - position.fileIndex || hunk.hunkIndex - position.hunkIndex;
}
