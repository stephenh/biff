import { rowLineIndex } from "./diffViewport";

/**
 * Select code or gutter rows only on an intentional click, without scrolling.
 *
 * Clicking a collapsed deletion strip selects its first deleted line, which opens the strip.
 * Leave text-selection drags and inline comment controls to their native handlers.
 */
export function installClickSelection(
  viewport: HTMLElement,
  select: (lineIndex: number) => void,
  openDeletion: (foldId: string) => void,
): () => void {
  let start: { x: number; y: number } | undefined;

  /** Remember the drag origin without interfering with native text selection. */
  function onPointerDown(event: PointerEvent) {
    start = event.button === 0 ? { x: event.clientX, y: event.clientY } : undefined;
  }

  /** Resolve syntax tokens and gutters through the diff's shadow root. */
  function onClick(event: MouseEvent) {
    const origin = start;
    start = undefined;
    if (
      !origin ||
      event.button !== 0 ||
      event.detail > 1 ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey
    )
      return;
    if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 4) return;
    const target = event.composedPath()[0];
    if (!(target instanceof Element)) return;
    const root = viewport.querySelector("diffs-container")?.shadowRoot;

    // The strip is a button, so check it before the other controls are skipped below.
    const strip = target.closest<HTMLElement>("[data-deletion-fold][data-host-fold-collapsed]");
    if (strip && root?.contains(strip) && strip.dataset.deletionFold) {
      openDeletion(strip.dataset.deletionFold);
      viewport.focus({ preventScroll: true });
      return;
    }

    if (target.closest("button, a, input, textarea, select, [contenteditable]")) return;
    const row = target.closest<HTMLElement>("[data-line-index]");
    if (!row || !root?.contains(row) || !row.dataset.lineIndex) return;
    if (target.closest("[data-content]") && window.getSelection()?.isCollapsed === false) return;
    select(rowLineIndex(row));
    viewport.focus({ preventScroll: true });
  }

  viewport.addEventListener("pointerdown", onPointerDown);
  viewport.addEventListener("click", onClick);
  return function cleanup() {
    viewport.removeEventListener("pointerdown", onPointerDown);
    viewport.removeEventListener("click", onClick);
  };
}
