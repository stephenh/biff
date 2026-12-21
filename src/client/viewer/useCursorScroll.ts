import { useEffect, useRef, type RefObject } from "react";
import type { FileDiffMetadata, VirtualizedFileDiff, Virtualizer } from "@pierre/diffs";
import type { ReviewLine } from "../../shared/discussions/discussion";
import type { ViewerNavigation } from "../navigation/viewerNavigation";
import { createSmoothScroll, type SmoothScroll } from "../ui/smoothScroll";
import { diffContainer, revealDiffLine } from "./diffViewport";

/**
 * Mark the cursor's row in the main reading pane, and scroll to it when navigation asks.
 *
 * This is the DOM side of `ViewerNavigation`: it measures rows and scrolls, and never moves the
 * cursor. Each new `nav.scroll.id` asks for one scroll. The hook remembers the last id it handled,
 * plus an id to scroll for again when a resize or a fold change moves the rows under the cursor.
 */
export function useCursorScroll(options: {
  viewport: RefObject<HTMLDivElement | null>;
  virtualizer: Virtualizer;
  diffInstance: RefObject<VirtualizedFileDiff | undefined>;
  /** The diff Pierre rendered last, which full source can replace. */
  activeDiff: RefObject<FileDiffMetadata>;
  /** The latest navigation, whose `scroll` asks for scrolls. */
  navigation: RefObject<ViewerNavigation>;
}) {
  const viewport = options.viewport;
  // The file the viewport last scrolled to; null before the first scroll.
  const lastScrolledFile = useRef<FileDiffMetadata | null>(null);
  const scrolling = useRef<SmoothScroll | undefined>(undefined);
  // The last `nav.scroll.id` the viewport scrolled for, or showed without scrolling.
  const handledScroll = useRef<number | undefined>(undefined);
  // A `nav.scroll.id` to scroll for again, after a resize or a fold change moved the rows.
  const rescrollId = useRef<number | undefined>(undefined);
  const rememberScrollHeight = useResizeAnchor(viewport, {
    // A pending navigation positions the code itself; before the first scroll there is nothing to keep.
    canAnchor: () => Boolean(lastScrolledFile.current) && !pending(),
    cancelScroll: () => scrolling.current?.cancel(),
  });

  useEffect(() => () => scrolling.current?.destroy(), []);

  /** Whether the latest navigation still needs a scroll, or a resize asked for one again. */
  function pending(): boolean {
    const scroll = options.navigation.current.scroll;
    return (
      (scroll.id !== handledScroll.current && scroll.mode !== "none") ||
      rescrollId.current === scroll.id
    );
  }

  /** Scroll to the cursor again on the next show, because the rows under it moved. */
  function rescroll() {
    rescrollId.current = options.navigation.current.scroll.id;
  }

  /** Stop an unfinished smooth scroll, and say which kind of scroll it was. */
  function cancel() {
    return scrolling.current?.cancel();
  }

  /** Whether the viewport hasn't scrolled to `file` yet, as when the file just opened. */
  function firstShow(file: FileDiffMetadata): boolean {
    return lastScrolledFile.current !== file;
  }

  /** Record that the viewport has shown the latest navigation, so it doesn't scroll for it again. */
  function finish() {
    handledScroll.current = options.navigation.current.scroll.id;
    rescrollId.current = undefined;
  }

  /** Show the top of a file without text hunks, such as a mode-only change. */
  function showTop() {
    cancel();
    if (viewport.current) viewport.current.scrollTop = 0;
    finish();
  }

  /** Show a file whose cursor is hidden in a folded import group: no highlight, code at the top. */
  function showWithoutCursor(file: FileDiffMetadata) {
    // An unfinished spring would treat this scroll as a layout correction and add it to its target.
    cancel();
    const element = viewport.current;
    const container = diffContainer(element);
    if (!element || !container?.shadowRoot) return;
    for (const previous of container.shadowRoot.querySelectorAll("[data-biff-focused]"))
      previous.removeAttribute("data-biff-focused");
    // Scroll the diff's top to 8px below the viewport's top, past the centering
    // spacer. The 8px is a small visual gap, as in the file-start scroll below.
    element.scrollTop +=
      container.getBoundingClientRect().top - element.getBoundingClientRect().top - 8;
    lastScrolledFile.current = file;
    finish();
  }

  /**
   * Mark the cursor's row, and scroll to it if navigation asked to. Returns whether it was marked.
   *
   * A row outside the mounted window isn't marked. A pending scroll asks Pierre to mount it, and the
   * next render shows it; otherwise the viewport stays where the reader put it.
   *
   * When `scroll.offset` is set, keep the row that many pixels below the viewport's top.
   */
  function show(file: FileDiffMetadata, row: number | undefined, location: ReviewLine): boolean {
    const element = viewport.current;
    const content = diffContainer(element);
    const root = content?.shadowRoot;
    if (!element || !content || !root) return false;
    const line =
      row === undefined
        ? null
        : root.querySelector<HTMLElement>(
            `[data-line][data-line-index^="${row},"], [data-line][data-line-index="${row}"]`,
          );
    if (!line) {
      if (pending()) reveal(location);
      return false;
    }
    for (const previous of root.querySelectorAll("[data-biff-focused]"))
      previous.removeAttribute("data-biff-focused");
    line.setAttribute("data-biff-focused", "");
    // The row is marked. Only scroll when a caller asked to.
    if (!pending()) return true;

    const { mode, offset } = options.navigation.current.scroll;
    const bounds = line.getBoundingClientRect();
    // Animate navigation within a file, but avoid sweeping through unrelated code
    // when opening a new file. Repeated keypresses share one moving scroll target.
    const smooth =
      offset === undefined &&
      lastScrolledFile.current === file &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches;
    const openingAtStart = lastScrolledFile.current !== file && mode === "fileStart";
    // Skip the centering spacer on file load so code starts beside the picker.
    // All three branches compute a target scrollTop. `scrollTop + (rect.top - viewport top)`
    // is the scrollTop that puts that rect's top at the viewport's top.
    // - File start: that position for the diff, minus an 8px gap above the code.
    // - After a save: that position for the edited row, minus its previous distance from the top.
    // - Centering: add half the row's height and subtract half the viewport's.
    //   I.e. scrollTop 1000, viewport top 50 and height 800, row top 650 and
    //   height 20: 1000 + 650 + 10 - 50 - 400 = 1210, which centers the row.
    const top = openingAtStart
      ? element.scrollTop +
        content.getBoundingClientRect().top -
        element.getBoundingClientRect().top -
        8
      : offset !== undefined
        ? element.scrollTop + bounds.top - element.getBoundingClientRect().top - offset
        : element.scrollTop +
          bounds.top +
          bounds.height / 2 -
          element.getBoundingClientRect().top -
          element.clientHeight / 2;
    scrolling.current ??= createSmoothScroll(element);
    if (mode === "follow") scrolling.current.follow(top, smooth);
    else scrolling.current.to(top, smooth, "navigation");
    rememberScrollHeight(element);
    lastScrolledFile.current = file;
    finish();
    return true;
  }

  /** Reveal an offscreen source coordinate through Pierre's native layout estimate. */
  function reveal(location: ReviewLine): boolean {
    const instance = options.diffInstance.current;
    if (!instance || instance.fileDiff !== options.activeDiff.current) return false;
    cancel();
    return revealDiffLine(
      instance,
      options.virtualizer,
      location,
      (viewport.current?.clientHeight ?? 0) / 2,
    );
  }

  return { pending, rescroll, cancel, firstShow, showTop, showWithoutCursor, show };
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
