import type { InlineEdit } from "../progress/useApprovalEdits";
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
`;

/**
 * Insert or remove strike spans, toggle row attributes and update CSS highlights in Pierre's shadow DOM.
 *
 * Two paths lead here, in either order:
 * - **Rows change:** Pierre chooses the render range (viewport plus overscan) and mounts those
 *   rows. `DiffSurface` forwards Pierre's `onPostRender` to `Viewer.onRender`, which restores the marks
 *   after scrolling or syntax highlighting replaces rows.
 * - **Edits change:** `useApprovalEdits` supplies a map for the whole open file, keyed by
 *   new-side line number. A layout effect in `Viewer` updates the existing rows when the
 *   comparison arrives, the reader approves a hunk, or an approval rolls back.
 *
 * The row query below is where the two meet. Walk the mounted additions and look up each
 * `data-line` in the map. Scrolling doesn't diff the file again or scan all its edits.
 *
 * Pierre owns the rows and syntax spans. Biff sets an attribute on new rows and uses CSS
 * highlights for changed characters. Only a strike needs extra space. I.e. for 3 → 5,
 * `Range.insertNode` puts an empty `<span data-approved-text="3"></span>` before the 5.
 * CSS draws the struck 3 with `::before`, so selection, search and comments still see only 5.
 * Reuse unchanged spans so updating a mounted row doesn't disturb the browser's selection.
 */
export function syncApprovalEditsInDOM(
  container: HTMLElement,
  edits?: Map<number, InlineEdit>,
): void {
  const root = container.shadowRoot;
  CSS.highlights.delete("biff-approval");
  if (!root || (!edits?.size && !root.querySelector("[data-comparison-source]"))) return;
  const highlight = new Highlight();
  // A search hit should remain visible on top of the approval highlight.
  highlight.priority = -1;
  let restore: ReturnType<typeof captureLineAnchor>;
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

/** Distinguish earlier approvals from versions the reader only saw. */
function labelStrike(strike: HTMLElement, source: InlineEdit["source"]) {
  strike.setAttribute("aria-label", `Previously ${source}: ${strike.dataset.approvedText}`);
}
