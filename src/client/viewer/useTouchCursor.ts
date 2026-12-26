import { useRef, type RefObject } from "react";
import type { ViewerNavigation } from "../navigation/viewerNavigation";
import { diffRowsOnScreen, rowLineIndex } from "./diffViewport";

/**
 * Keep the cursor on screen while the reader scrolls by touch.
 *
 * The touch controls act on the cursor, so the cursor must be on visible code. Mouse and trackpad
 * scrolling leaves the cursor alone, because `j` and `n` continue from it and scroll there.
 */
export function useTouchCursor(options: {
  viewport: RefObject<HTMLElement | null>;
  /** The latest navigation. A click, key or button that moves the cursor changes its `scroll.id`. */
  navigation: RefObject<ViewerNavigation>;
  /** Whether the viewport still has to scroll to the latest navigation. */
  pending(): boolean;
  /** Put the cursor on a unified row without scrolling. */
  select(row: number): void;
}) {
  // Scroll events don't say what caused them, so this tells `follow` which ones came from touch.
  // It holds the `scroll.id` from the last touch, or undefined when the reader isn't using touch.
  // After the reader lifts their finger, the viewport keeps scrolling and the id still matches.
  // When a button or key moves the cursor, the id changes, so `follow` ignores that scroll.
  const touchedScrollId = useRef<number | undefined>(undefined);

  /** Start following, because the reader's finger moved. */
  function start() {
    touchedScrollId.current = options.navigation.current.scroll.id;
  }

  /** Stop following, because the reader switched to a mouse or trackpad. */
  function stop() {
    touchedScrollId.current = undefined;
  }

  /** Move the cursor to a visible line if a touch scroll took it off screen. */
  function follow() {
    const viewport = options.viewport.current;
    // A pending navigation hasn't scrolled to its line yet. Moving the cursor now would replace
    // that navigation, and the reader would never reach the line.
    if (!viewport || options.pending()) return;
    if (touchedScrollId.current !== options.navigation.current.scroll.id) return;
    // The reader may have tapped this line to comment on it, so keep it for as long as it shows.
    if (diffRowsOnScreen(viewport, "[data-biff-focused]").length) return;

    // Prefer changed lines, because Approve acts on the cursor's hunk. An unchanged line belongs to
    // the hunk above it. That hunk may be off screen, so Approve would scroll away from this code.
    // Without a changed line in view, use an unchanged one so that the `c` button still
    // has a visible line.
    const rows = diffRowsOnScreen(viewport, "[data-content] > [data-line]");
    const changed = rows.filter((row) => row.dataset.lineType?.startsWith("change-"));
    const candidates = changed.length ? changed : rows;
    if (!candidates.length) return;

    // Take the line nearest to where people read, a third of the way down the viewport. This
    // leaves room to scroll in either direction before the cursor has to move again.
    // I.e. for a viewport from 50px to 650px, `readingTop` is 250px.
    const bounds = viewport.getBoundingClientRect();
    const readingTop = bounds.top + bounds.height / 3;
    const nearest = candidates.reduce((best, row) =>
      Math.abs(row.getBoundingClientRect().top - readingTop) <
      Math.abs(best.getBoundingClientRect().top - readingTop)
        ? row
        : best,
    );
    options.select(rowLineIndex(nearest));
    // Selecting the line changed the id. Record the new one, so `follow` keeps running for the rest
    // of this scroll.
    touchedScrollId.current = options.navigation.current.scroll.id;
  }

  return { start, stop, follow };
}
