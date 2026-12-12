import type { ApprovalEdit } from "../progress/approvalEdits";
import { textRange } from "../search/fileSearchMatches";
import { captureLineAnchor } from "./lineAnchor";

export const approvalCSS = `
  [data-added-since-approval] { background-color: #205437 !important; }
  ::highlight(biff-approval) { background-color: #f1c36c; color: #201909; }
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
 * Paint only mounted additions. The struck text is CSS content, so selecting, searching
 * and commenting still use the current source columns.
 *
 * Pierre can replace rows after highlighting or scrolling. Keep existing strikes in place
 * across renders so a native selection never loses its anchor.
 */
export function paintApprovalEdits(container: HTMLElement, edits?: Map<number, ApprovalEdit>) {
  const root = container.shadowRoot;
  CSS.highlights.delete("biff-approval");
  if (
    !root ||
    (!edits?.size && !root.querySelector("[data-approved-text],[data-added-since-approval]"))
  )
    return;
  const highlight = new Highlight();
  // A search hit should remain visible on top of the approval highlight.
  highlight.priority = -1;
  let restore: ReturnType<typeof captureLineAnchor>;
  for (const row of root.querySelectorAll<HTMLElement>(
    '[data-content] > [data-line][data-line-type="change-addition"]',
  )) {
    const edit = edits?.get(Number(row.dataset.line));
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
        strike.setAttribute("aria-label", `Previously approved: ${change.removed}`);
        range.insertNode(strike);
      }
    }
  }
  if (highlight.size) CSS.highlights.set("biff-approval", highlight);
  restore?.();
}
