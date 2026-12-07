import { diffArrays } from "diff";

interface PatchLine {
  text: string;
  comparison: string;
  noNewline: boolean;
}

/**
 * Hide whitespace-only edits without changing old/new file coordinates.
 *
 * Re-diff each replacement block with Git's ignore-all-space semantics. Equal
 * pairs become context, consuming one line on each side, so hunk headers and
 * GitHub comment line numbers remain valid. Keep metadata-only changes intact.
 */
export function hideWhitespace(patch: string): string {
  return patch
    .split(/(?=^diff --git )/m)
    .map(filterFile)
    .join("");
}

/**
 * One file's diff without its whitespace-only hunks, or "" when nothing else changed.
 *
 * The header stays as is.
 */
function filterFile(file: string): string {
  const sections = file.split(/(?=^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/m);
  if (sections.length === 1) return file;
  const header = sections.shift()!;
  const hunks = sections.map(filterHunk).filter(Boolean);
  if (
    !hunks.length &&
    !/^(?:old mode |new mode |rename |copy |new file mode |deleted file mode )/m.test(header)
  )
    return "";
  return header + hunks.join("");
}

/**
 * Replace whitespace-equivalent deleted/added pairs with new-side context.
 *
 * Returns "" when every edit in the hunk was whitespace, so `filterFile` drops it.
 * Each equal pair becomes one context line, which uses one old and one new line,
 * so the `@@` header's counts stay right. I.e. `-  a()` / `+a()` becomes ` a()`.
 */
function filterHunk(hunk: string): string {
  // `lines[0]` is the `@@` header. The text ends with "\n", so the last entry is
  // "", which is copied as-is and lets `join` restore the final newline.
  const lines = hunk.split("\n");
  const result = [lines[0]];
  // Whether any real addition or deletion survives.
  let changed = false;
  // `index` advances inside the loop body, by one line or one whole run of edits.
  for (let index = 1; index < lines.length;) {
    // Context lines and stray markers are copied unchanged.
    if (!/^[+-]/.test(lines[index])) {
      result.push(lines[index++]);
      continue;
    }
    // Collect one run of consecutive -/+ lines, splitting it by side.
    const oldLines: PatchLine[] = [];
    const newLines: PatchLine[] = [];
    while (index < lines.length && /^[+-]/.test(lines[index])) {
      const line = lines[index++];
      // A missing-newline marker belongs to the line just read; consume it with that line.
      const noNewline = lines[index] === "\\ No newline at end of file";
      if (noNewline) index++;
      const text = line.slice(1);
      (line[0] === "-" ? oldLines : newLines).push({
        text,
        comparison: text.replace(/[\t\v\f\r ]/g, ""),
        noNewline,
      });
    }
    // Re-diff the run ignoring spacing. For equal parts, `diffArrays` returns the
    // new side's lines, so they become context with the new text.
    const edits = diffArrays(oldLines, newLines, { comparator: equivalent });
    for (const edit of edits) {
      const prefix = edit.added ? "+" : edit.removed ? "-" : " ";
      if (edit.added || edit.removed) changed = true;
      for (const line of edit.value) {
        result.push(prefix + line.text);
        if (line.noNewline) result.push("\\ No newline at end of file");
      }
    }
  }
  // A hunk with only whitespace edits is now all context; drop it.
  return changed ? result.join("\n") : "";
}

/** Ignore spacing within lines, but retain added/removed lines and EOF changes. */
function equivalent(a: PatchLine, b: PatchLine): boolean {
  return a.noNewline === b.noNewline && a.comparison === b.comparison;
}
