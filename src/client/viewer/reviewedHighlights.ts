import type { FileDiffMetadata } from "@pierre/diffs";
import { matchesHunk, type RenderedHunk } from "../../shared/diffs/hunkIdentity";
import type { SinceReview } from "../../shared/progress/sinceReview";
import { lineLocation } from "../navigation/navigation";
import { rowLineIndex } from "./diffViewport";

interface ReviewedHighlights {
  reviewedCSS: string;
  flaggedLines: Set<string>;
}

/** Prepare marks for every rendered hunk, including auto-reviewed files that don't contribute to progress. */
export function reviewedHighlights(
  file: FileDiffMetadata,
  hunks: RenderedHunk[],
  reviewed: (hunk: RenderedHunk) => boolean,
  historicalHunks: SinceReview["hunks"],
  hasFollowUp: (hunk: RenderedHunk) => boolean,
): ReviewedHighlights {
  // `rules` selects the code in reviewed hunks, and `numbers` selects the line numbers beside it.
  const rules: string[] = [];
  const numbers: string[] = [];
  const accents: string[] = [];
  const flaggedLines = new Set<string>();
  for (const hunk of hunks) {
    const approved = reviewed(hunk);
    const flagged = hasFollowUp(hunk);
    const isNew = historicalHunks.some(
      (unit) => unit.present && unit.sinceReview === "new" && matchesHunk(unit, hunk),
    );
    if (!approved && !flagged && !isNew) continue;

    // Source line numbers remain stable when Pierre hydrates omitted context.
    // The side distinguishes a deletion from an addition with the same number.
    for (let row = hunk.start; row <= hunk.end; row++) {
      const location = lineLocation(file, row);
      if (!location) continue;
      const type = location.side === "LEFT" ? "change-deletion" : "change-addition";
      const selector = `[data-line-type="${type}"]`;
      const gutter = `[data-column-number="${location.line}"]${selector}`;
      if (flagged) flaggedLines.add(`${type}:${location.line}`);
      if (isNew) accents.push(gutter);
      if (approved) {
        rules.push(`[data-line="${location.line}"]${selector}`);
        // Dim only the number. Its gutter cell also holds the current hunk's bar and the comment badge,
        // so dimming the whole cell would dim them too.
        numbers.push(`${gutter} > [data-line-number-content]`);
      }
    }
  }

  const css: string[] = [];
  if (rules.length) {
    css.push(`${rules.join(",")} { box-shadow: inset -4px 0 #6caa87; }`);
    css.push(`${[...rules, ...numbers].join(",")} { opacity: .58; }`);
  }
  if (accents.length) {
    css.push(
      `${accents.join(",")} { box-shadow: inset 3px 0 #c599e8; --biff-history-width: 3px; }`,
    );
  }
  return { reviewedCSS: css.join("\n"), flaggedLines };
}

/**
 * Refresh mounted rows after Pierre renders or the reader moves, approves or flags a hunk.
 * Progress only changes paint; keep it out of Pierre's options to avoid rebuilding rows mid-scroll.
 */
export function syncReviewedHighlightsInDOM(
  container: HTMLElement,
  highlights: ReviewedHighlights,
  starts: number[],
  currentHunkIndex: number,
  hunkReviewed: boolean,
): void {
  const { reviewedCSS, flaggedLines } = highlights;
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
