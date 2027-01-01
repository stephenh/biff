import type { CommentSelection } from "./lineComments";
import { createSmoothScroll } from "../ui/smoothScroll";

// Pixel budgets for placing the comment box. They are layout tuning values, not
// measured from CSS:
// - `gap`: space between the source row and the box.
// - `composerRoom`: room kept below the row for the box when scrolling it into place.
// - 90: the highest top for a box without a row, or for a box above its row.
// - 180: the lowest default top for a box without a row anchor.
// - 240: the least space below a row that still counts as usable.
// - 20: a margin below the box, the same as the overlay's minimum side inset in style.css.
const gap = 8;
const composerRoom = 480;

/** Place comments beside the line's vertical bounds, never by clamping the box across it. */
export function commentOverlayStyle(selection: CommentSelection) {
  const anchor = selection.anchor;
  // With a row, start just below it. Without one, leave `composerRoom` below the
  // box, kept between 90 and 180px from the top. I.e. a 900px window gives 180,
  // and a 500px window gives 90.
  const top = anchor
    ? anchor.bottom + gap
    : Math.max(90, Math.min(180, window.innerHeight - composerRoom));
  // A short viewport or a clamped scroll range may leave more usable space above the line.
  // Above: pin the box's bottom `gap` above the row, and let it grow up to 90px from the top.
  if (anchor && (anchor.above ?? preferAbove(anchor.top, anchor.bottom))) {
    return {
      top: "auto",
      bottom: window.innerHeight - anchor.top + gap,
      maxHeight: Math.max(0, anchor.top - 90 - gap),
    };
  }
  // Below: the box may grow down to 20px above the window's bottom.
  return { top, bottom: "auto", maxHeight: `calc(100dvh - ${top + 20}px)` };
}

/** Measure the source line without its comment previews. */
export function sourceLineBounds(row: HTMLElement): {
  top: number;
  bottom: number;
  height: number;
} {
  const bounds = row.getBoundingClientRect();
  // The first preview starts where the code ends, even when the source wraps onto several lines.
  const preview = row.querySelector("[data-biff-comment-preview]");
  const bottom = preview?.getBoundingClientRect().top ?? bounds.bottom;
  return { top: bounds.top, bottom, height: bottom - bounds.top };
}

/** Retarget the line-navigation spring and let the dialog follow the moving source row. */
export function prepareCommentAnchor(row: HTMLElement): NonNullable<CommentSelection["anchor"]> {
  const root = row.getRootNode();
  const viewport = (root instanceof ShadowRoot ? root.host : row).closest<HTMLElement>(".viewport");
  const bounds = sourceLineBounds(row);
  // How far the viewport will actually scroll, in pixels. Positive scrolls down.
  let shift = 0;
  if (viewport) {
    // The row should end up between `visibleTop` and `bottom`, which leaves
    // `composerRoom` below it. In a short window that band would be thinner than
    // the row, so `bottom` becomes `visibleTop` plus the row's height instead.
    const visibleTop = viewport.getBoundingClientRect().top + gap;
    const bottom = Math.max(visibleTop + bounds.height, window.innerHeight - composerRoom - gap);
    // Above the band: scroll up by the overlap (negative). Below it: scroll down by
    // the overlap. Inside it: don't scroll. I.e. in a 1000px window `bottom` is 512,
    // so a row whose bottom is at 600 scrolls down 88px.
    const delta =
      bounds.top < visibleTop ? bounds.top - visibleTop : Math.max(0, bounds.bottom - bottom);
    // Clamp to the scroll range; `shift` is what remains after the clamp.
    const target = Math.max(
      0,
      Math.min(viewport.scrollHeight - viewport.clientHeight, viewport.scrollTop + delta),
    );
    shift = target - viewport.scrollTop;
    createSmoothScroll(viewport).to(
      target,
      !matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
  }
  const current = sourceLineBounds(row);
  // Choose a side using the destination, so the box never flips sides during the animation.
  // Scrolling down by `shift` moves the row up by `shift`.
  return {
    top: current.top,
    bottom: current.bottom,
    row,
    viewport: viewport ?? undefined,
    above: preferAbove(bounds.top - shift, bounds.bottom - shift),
  };
}

/**
 * Use the space above only when scrolling cannot leave a usable composer below.
 *
 * `below` is the room under the row after the gap and the 20px bottom margin.
 * Go above only when that is under 240px and the room above is larger.
 * I.e. in an 800px window, a row from 600 to 630 has 142px below and 502px above,
 * so the box goes above.
 */
function preferAbove(top: number, bottom: number) {
  const below = window.innerHeight - bottom - gap - 20;
  return below < 240 && top - 90 - gap > below;
}
