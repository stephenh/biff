import type { FileDiffMetadata, FileDiffOptions } from "@pierre/diffs";
import type { ReviewLine } from "../../shared/discussions/discussion";
import { diffSelectionRange } from "./diffTextSelection";
import { findDiffLine } from "./diffViewport";

type LayoutAnchor = ReturnType<
  NonNullable<FileDiffOptions<undefined, undefined>["getLayoutAnchor"]>
>;

/**
 * The row the cursor is on, for Pierre to keep in place when it rebuilds rows.
 *
 * Pierre does the scrolling.
 */
export function readLineAnchor(
  root: ShadowRoot | null | undefined,
  file: FileDiffMetadata,
  location: ReviewLine | undefined,
): ReturnType<NonNullable<FileDiffOptions<undefined, undefined>["getLayoutAnchor"]>> {
  const line = location && findDiffLine(root, file, location);
  const viewport = root?.host.closest<HTMLElement>(".viewport");
  if (!line || !viewport || !location) return;
  return {
    line: location.line,
    side: location.side === "LEFT" ? "deletions" : "additions",
    offset: line.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  };
}

/**
 * The row the editor's caret is on, for Pierre to keep in place when an edit rebuilds rows.
 *
 * An edit that adds or removes a row moves the rows below it. The line the reader is typing on
 * must stay where it is, so it is the anchor rather than the review cursor.
 */
export function readCaretAnchor(root: ShadowRoot | null | undefined): LayoutAnchor {
  const node = root ? diffSelectionRange(root)?.startContainer : undefined;
  const row = (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>(
    "[data-line]",
  );
  const viewport = root?.host.closest<HTMLElement>(".viewport");
  if (!root || !row || !viewport || !root.contains(row)) return;
  return {
    line: Number(row.dataset.line),
    side: row.dataset.lineType === "change-deletion" ? "deletions" : "additions",
    offset: row.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  };
}

/**
 * Keep selection still while Biff synchronously changes comment-preview heights.
 *
 * Unlike folds, these previews change outside Pierre's render. Holding on to the row element is
 * safe here, because nothing re-renders rows between capture and restore.
 */
export function captureLineAnchor(
  root: ShadowRoot | null | undefined,
): (() => boolean) | undefined {
  const line = root?.querySelector<HTMLElement>("[data-biff-focused], [data-biff-pinned]");
  const viewport = root?.host.closest<HTMLElement>(".viewport");
  const identity = line?.dataset.lineIndex;
  if (!line || !viewport || !identity) return;
  const top = line.getBoundingClientRect().top;

  return function restore() {
    const current = root?.querySelector<HTMLElement>(`[data-line][data-line-index="${identity}"]`);
    if (!current) return false;
    viewport.scrollTo({
      top: viewport.scrollTop + current.getBoundingClientRect().top - top,
      behavior: "instant",
    });
    return true;
  };
}

/** A line for the next viewer of `path` to show `offset` px below the viewport's top. */
interface HeldLine {
  path: string;
  line: number;
  offset: number;
  expiresAt: number;
}

let heldLine: HeldLine | undefined;

/**
 * Ask the viewer that opens `path` next to show a new-side `line` where it is on screen now.
 *
 * Saving an edit reloads the review, which mounts a new viewer that would center its saved
 * cursor. The request expires, so a reload that never arrives cannot move a later visit.
 */
export function holdLine(path: string, line: number, offset: number) {
  heldLine = { path, line, offset, expiresAt: performance.now() + 15_000 };
}

/** Take the line held for `path`, if a viewer asked for one in the last few seconds. */
export function takeHeldLine(
  path: string | undefined,
): { line: number; offset: number } | undefined {
  const held = heldLine;
  if (!held || held.path !== path) return;
  heldLine = undefined;
  return performance.now() < held.expiresAt ? held : undefined;
}
