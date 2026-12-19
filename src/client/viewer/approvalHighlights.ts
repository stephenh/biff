import type { ComparisonSource, InlineComparisons } from "../progress/useApprovalEdits";
import { textRange } from "../search/fileSearchMatches";
import { captureLineAnchor } from "./lineAnchor";

export const approvalCSS = `
  [data-added-since-approval],
  ::highlight(biff-approval) { background-color: #205437 !important; }
  [data-approved-text]::before {
    content: attr(data-approved-text);
    text-decoration: line-through;
    padding-inline: .12em;
    margin-right: .08em;
    background: #623a3b;
    color: #ffc1b7;
    user-select: none;
    pointer-events: none;
  }
  /* Only move comparison icons right when one shares a line with a comment. */
  :host([data-comparisons="with-comments"]) { --biff-comparison-offset: var(--biff-comment-space); }
  :host([data-comparisons]) [data-column-number] {
    padding-left: calc(max(2ch, 21px) + var(--biff-comparison-offset, 0px));
  }
  [data-comparison-icon] {
    position: absolute;
    top: .5lh;
    transform: translateY(-50%);
    left: calc(6px + var(--biff-comparison-offset, 0px));
    width: clamp(13px, .82em, 20px);
    aspect-ratio: 1;
    background: #a2d6ad;
    mask: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'><path d='M2 3v5h5M2.4 8a8 8 0 1 1 .4 5.5M7 10.5l2.3 2.3L14 8'/></svg>") center / contain no-repeat;
  }
  [data-comparison-icon="seen"] {
    background: #b4bdca;
    mask-image: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20'><path d='M1 10Q10-3 19 10Q10 23 1 10Z' fill='none' stroke='black' stroke-width='1.7'/><circle cx='10' cy='10' r='3'/></svg>");
  }
`;

/**
 * Insert or remove strike spans, toggle row attributes and update CSS highlights in Pierre's shadow DOM.
 *
 * Two paths lead here, in either order:
 * - **Rows change:** Pierre chooses the render range (viewport plus overscan) and mounts those
 *   rows. `DiffSurface` forwards Pierre's `onPostRender` to `Viewer.onRender`, which restores the marks
 *   after scrolling or syntax highlighting replaces rows.
 * - **Edits change:** `useApprovalEdits` maps icons and edits separately by new-side line
 *   number for the whole file. A layout effect in `Viewer` updates the existing rows when the
 *   comparison arrives, the reader approves a hunk, or an approval rolls back.
 *
 * The row query below is where the two meet. Walk the mounted additions and look up each
 * `data-line` in the map. Scrolling doesn't diff the file again or scan all its edits.
 *
 * Pierre owns the rows and syntax spans. Biff sets an attribute on new rows and uses CSS
 * highlights for changed characters. Only a strike takes space in the code. I.e. for 3 → 5,
 * `Range.insertNode` puts an empty `<span data-approved-text="3"></span>` before the 5.
 * CSS draws the struck 3 with `::before`, so selection, search and comments still see only 5.
 * Reuse unchanged spans so updating a mounted row doesn't disturb the browser's selection.
 */
export function syncApprovalEditsInDOM(
  container: HTMLElement,
  comparisons: InlineComparisons | undefined,
  sharedGutter = false,
): void {
  const root = container.shadowRoot;
  const edits = comparisons?.edits;
  CSS.highlights.delete("biff-approval");
  if (!root || (!edits?.size && !container.dataset.comparisons)) return;
  // Widening the gutter can wrap code above the cursor before we even insert a strike.
  let restore: ReturnType<typeof captureLineAnchor>;
  const layout = edits?.size ? (sharedGutter ? "with-comments" : "alone") : undefined;
  if (container.dataset.comparisons !== layout) {
    restore = captureLineAnchor(root);
    if (layout) container.dataset.comparisons = layout;
    else delete container.dataset.comparisons;
  }
  syncComparisonIcons(root, comparisons?.icons);
  const highlight = new Highlight();
  // A search hit should remain visible on top of the approval highlight.
  highlight.priority = -1;
  // Include rows with no edit now: approving a hunk must clear its old marks.
  for (const row of root.querySelectorAll<HTMLElement>(
    '[data-content] > [data-line][data-line-type="change-addition"]',
  )) {
    const edit = edits?.get(Number(row.dataset.line));
    // New lines have no strike to label. Give them the same comparison hint on hover.
    const sourceChanged = row.dataset.comparisonSource !== edit?.source;
    if (sourceChanged) {
      if (edit) {
        row.dataset.comparisonSource = edit.source;
        row.title =
          edit.source === "seen"
            ? "Changed since you saw this hunk"
            : "Changed since you approved this hunk";
      } else {
        delete row.dataset.comparisonSource;
        row.removeAttribute("title");
      }
    }
    row.toggleAttribute("data-added-since-approval", !!edit && !edit.changes);
    const strikes = row.querySelectorAll<HTMLElement>("[data-approved-text]");
    const removed = edit?.changes?.filter((change) => change.removed) ?? [];
    const update =
      strikes.length !== removed.length ||
      removed.some(
        (change, i) =>
          strikes[i].dataset.approvedText !== change.removed ||
          Number(strikes[i].dataset.column) !== change.start,
      );
    if (update) {
      // Struck text can wrap a line above the cursor. Keep the focused line still.
      restore ??= captureLineAnchor(root);
      for (const strike of strikes) strike.remove();
    } else if (sourceChanged && edit) {
      // An approval in another tab can change the label without changing the text.
      for (const strike of strikes) labelStrike(strike, edit.source);
    }
    if (!edit?.changes) continue;

    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    // Insert right to left. Splitting a text node at column 12 preserves offsets 0–11.
    for (const change of [...edit.changes].reverse()) {
      const range = textRange(nodes, change);
      if (!row.contains(range.startContainer)) continue;
      if (change.end > change.start) highlight.add(range);
      if (update && change.removed) {
        const strike = document.createElement("span");
        strike.dataset.approvedText = change.removed;
        strike.dataset.column = String(change.start);
        labelStrike(strike, edit.source);
        range.insertNode(strike);
      }
    }
  }
  if (highlight.size) CSS.highlights.set("biff-approval", highlight);
  restore?.();
}

/**
 * Show the baseline where hunk navigation lands, even when the first edit is farther down.
 *
 * Pierre mounts gutter cells separately from code rows. Check only addition cells
 * because a deletion can have the same line number.
 */
function syncComparisonIcons(root: ShadowRoot, icons?: Map<number, ComparisonSource>) {
  for (const cell of root.querySelectorAll<HTMLElement>(
    '[data-gutter] > [data-column-number][data-line-type="change-addition"]',
  )) {
    const source = icons?.get(Number(cell.dataset.columnNumber));
    const icon = cell.querySelector<HTMLElement>("[data-comparison-icon]");
    if (!source) {
      icon?.remove();
      continue;
    }
    if (icon?.dataset.comparisonIcon === source) continue;
    const marker = icon ?? document.createElement("span");
    marker.dataset.comparisonIcon = source;
    marker.title =
      source === "approved"
        ? "Previously approved · needs review"
        : "Previously seen · no matching approval";
    marker.setAttribute("role", "img");
    marker.setAttribute("aria-label", marker.title);
    if (!icon) cell.append(marker);
  }
}

/** Distinguish earlier approvals from versions the reader only saw. */
function labelStrike(strike: HTMLElement, source: ComparisonSource) {
  strike.setAttribute("aria-label", `Previously ${source}: ${strike.dataset.approvedText}`);
}
