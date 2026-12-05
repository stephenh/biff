/**
 * Read the unified line index of a rendered diff row.
 *
 * Pierre writes `data-line-index` as "unified,split", such as "12,7"; Biff navigates by the first.
 */
export function rowLineIndex(row: HTMLElement): number {
  return Number(row.dataset.lineIndex?.split(",")[0]);
}
