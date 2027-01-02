import type { FileDiffLoadedFiles, FileDiffMetadata } from "@pierre/diffs";
import type { ReviewLine } from "../../shared/reviews/reviewThreads";

export interface SearchLine extends ReviewLine {
  text: string;
  hidden: boolean;
  /** How the diff changed this line. Context lines and lines outside the patch are "unchanged". */
  change: "added" | "removed" | "unchanged";
  /** `text` in lower case, so each keystroke doesn't have to convert every line again. */
  lowerText: string;
}

/** Search new/context lines once and retain removed symbols on the old side. */
export function searchLines(file: FileDiffMetadata, contents?: FileDiffLoadedFiles): SearchLine[] {
  const rows: Omit<SearchLine, "lowerText">[] = [];
  const visible = new Set<number>();
  for (const section of file.hunks) {
    let oldLine = section.deletionStart;
    let newLine = section.additionStart;
    for (const content of section.hunkContent) {
      if (content.type === "context") {
        for (let offset = 0; offset < content.lines; offset++) {
          visible.add(newLine);
          rows.push({
            path: file.name,
            side: "RIGHT",
            line: newLine++,
            text: file.additionLines[content.additionLineIndex + offset],
            hidden: false,
            change: "unchanged",
          });
          oldLine++;
        }
      } else {
        for (let offset = 0; offset < content.deletions; offset++)
          rows.push({
            path: file.name,
            side: "LEFT",
            line: oldLine++,
            text: file.deletionLines[content.deletionLineIndex + offset],
            hidden: false,
            change: "removed",
          });
        for (let offset = 0; offset < content.additions; offset++) {
          visible.add(newLine);
          rows.push({
            path: file.name,
            side: "RIGHT",
            line: newLine++,
            text: file.additionLines[content.additionLineIndex + offset],
            hidden: false,
            change: "added",
          });
        }
      }
    }
  }
  // Full new source includes omitted context without duplicating unchanged old lines.
  const source = contents?.newFile?.contents;
  if (source !== undefined) {
    const lines = source.split("\n");
    if (lines.at(-1) === "") lines.pop();
    lines.forEach((text, index) => {
      if (!visible.has(index + 1))
        rows.push({
          path: file.name,
          side: "RIGHT",
          line: index + 1,
          text,
          hidden: true,
          change: "unchanged",
        });
    });
  }
  return rows
    .sort((a, b) => a.line - b.line || a.side.localeCompare(b.side))
    .map((row) => ({ ...row, lowerText: row.text.toLowerCase() }));
}
