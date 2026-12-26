import type { FileDiffMetadata, VirtualizedFileDiff, Virtualizer } from "@pierre/diffs";
import type { ReviewLine } from "../../shared/discussions/discussion";
import { lineLocation } from "../navigation/navigation";

/** Source coordinates survive native context hydration; unified renderer indexes do not. */
export function findDiffLine(
  root: ShadowRoot | null | undefined,
  file: FileDiffMetadata,
  location: ReviewLine,
): HTMLElement | undefined {
  return Array.from(root?.querySelectorAll<HTMLElement>("[data-line]") ?? []).find((row) => {
    const candidate = lineLocation(file, rowLineIndex(row), location.side);
    return candidate?.line === location.line && candidate.side === location.side;
  });
}

/** Ask Pierre to mount a source coordinate before correcting its measured screen position. */
export function revealDiffLine(
  instance: VirtualizedFileDiff,
  virtualizer: Virtualizer,
  location: ReviewLine,
  offset: number,
): boolean {
  const bounds = instance.getLinePosition(
    location.line,
    location.side === "LEFT" ? "deletions" : "additions",
  );
  if (!bounds) return false;
  virtualizer.markDOMDirty();
  virtualizer.scrollTo({
    top: (instance.top ?? 0) + bounds.top + bounds.height / 2 - offset,
    behavior: "instant",
  });
  return true;
}

/**
 * Read the unified line index of a rendered diff row.
 *
 * Pierre writes `data-line-index` as "unified,split", such as "12,7"; Biff navigates by the first.
 */
export function rowLineIndex(row: HTMLElement): number {
  return Number(row.dataset.lineIndex?.split(",")[0]);
}

/** Pierre's custom element for the file mounted in a viewport; its shadow root holds the diff rows. */
export function diffContainer(viewport: HTMLElement | null | undefined): HTMLElement | undefined {
  return viewport?.querySelector<HTMLElement>("diffs-container") ?? undefined;
}

/** The mounted diff elements that match `selector` and show at least partly in the viewport. */
export function diffRowsOnScreen(viewport: HTMLElement, selector: string): HTMLElement[] {
  const pane = viewport.getBoundingClientRect();
  const rows = diffContainer(viewport)?.shadowRoot?.querySelectorAll<HTMLElement>(selector) ?? [];
  return Array.from(rows).filter((row) => {
    const bounds = row.getBoundingClientRect();
    // While the reader edits, `collapsedDeletionCSS` hides deleted lines but leaves them mounted.
    // The hidden lines have no height.
    return bounds.height > 0 && bounds.bottom > pane.top && bounds.top < pane.bottom;
  });
}
