import { parse } from "@babel/parser";
import type { FileDiffLoadedFiles, FileDiffMetadata } from "@pierre/diffs";

type LineKind = "import" | "blank" | "code";
type SourceLines = Map<number, LineKind>;
interface ImportRow {
  index: number;
  keys: string[];
  kind: LineKind;
  changed: boolean;
  /** Whether `importLines` lists the row, so its whole hunk belongs to imports. */
  known: boolean;
}

/** A diff file, with the import lines that Biff's server found when it saved the diff. */
export type ImportClassifiedFile = FileDiffMetadata & {
  /**
   * The changed lines of hunks that only change imports, as `side:line`, such as `RIGHT:4`.
   *
   * The server finds them from the file's full source, so the browser doesn't download it. It's
   * undefined when the server hasn't classified the file yet, and empty when it has no such hunk.
   */
  importLines?: ReadonlySet<string>;
};
export interface ImportGroup {
  start: number;
  end: number;
  changes: number;
  keys: string[];
  leading: boolean;
}

/**
 * Whether a file is TypeScript, such as `.ts`, `.mts`, `.cts` or `.tsx`.
 *
 * Only those get import folds.
 */
function isTypeScriptFile(name: string): boolean {
  return /\.(?:[cm]?ts|tsx)$/i.test(name);
}

/**
 * Request complete source only when a changed line could belong to a static import, and the server
 * hasn't already classified the file.
 */
export function importSourceMayHelp(file: ImportClassifiedFile): boolean {
  if (file.importLines || !file.isPartial || !isTypeScriptFile(file.name)) return false;
  // Pierre marks parsed patches partial even for added/deleted files, whose
  // entire source is already present. Fetching it again only delays the review.
  if (file.type === "new" || file.type === "deleted") return false;
  // Match any line that could belong to a static import, so the check stays loose:
  // - `import` followed by a space, quote, `{` or `*`. This skips `import(` and `import.meta`.
  // - `} from "…"`, the last line of a multiline import.
  // - A lone specifier inside a multiline import, such as `type Foo as Bar,  // note`.
  // The last pattern also matches lines like `return`. A false match only fetches source.
  const candidate =
    /^\s*(?:import(?=\s|['"{*])|}\s*from\s*['"]|(?:type\s+)?[\w$]+(?:\s+as\s+[\w$]+)?\s*,?\s*(?:\/\/.*)?$)/;
  return file.hunks.some((section) =>
    section.hunkContent.some(
      (content) =>
        content.type === "change" &&
        [
          ...file.deletionLines.slice(
            content.deletionLineIndex,
            content.deletionLineIndex + content.deletions,
          ),
          ...file.additionLines.slice(
            content.additionLineIndex,
            content.additionLineIndex + content.additions,
          ),
        ].some((line) => candidate.test(line.trimEnd())),
    ),
  );
}

/**
 * Group consecutive import declarations and their intervening blank/context lines.
 *
 * Parse old and new sources independently so multiline imports remain recognizable
 * when only their specifiers change. A missing patch gap is a boundary unless full
 * source proves it contains only imports. Changed business code is always a boundary.
 *
 * The walk emits one row per unified row, in order, so groups come out sorted by
 * row and never overlap. `start` and `end` are inclusive 0-based unified rows.
 */
export function findImportGroups(
  file: ImportClassifiedFile,
  contents?: FileDiffLoadedFiles,
): ImportGroup[] {
  if (!isTypeScriptFile(file.name)) return [];
  const oldSource = sourceLines(file, "old", contents?.oldFile?.contents);
  const newSource = sourceLines(file, "new", contents?.newFile?.contents);
  // Without full source, a changed line inside a multiline import, such as `  Foo,`, looks like code.
  // Trust the server's answer for those lines.
  const known = contents ? undefined : file.importLines;
  for (const key of known ?? []) {
    const [side, line] = key.split(":");
    const source = side === "LEFT" ? oldSource : newSource;
    if (source.get(Number(line)) === "code") source.set(Number(line), "import");
  }
  const groups: ImportGroup[] = [];
  // Rows of the stanza being built; `flush` turns them into a group and clears them.
  let rows: ImportRow[] = [];
  // The last old and new line of the previous @@ section, or 0 before the first one.
  let previousOldEnd = 0;
  let previousNewEnd = 0;

  for (const section of file.hunks) {
    const oldStart = firstLine(section.deletionStart, section.deletionCount);
    const newStart = firstLine(section.additionStart, section.additionCount);
    // Full-source context participates in the same metadata group even if the
    // native renderer currently represents it as an unchanged-lines separator.
    // `gap` counts the unchanged lines between the previous section and this one.
    // I.e. a previous section ending at old line 12 and this one starting at 20 leaves 7.
    const gap = oldStart - previousOldEnd - 1;
    // Unchanged lines line up one-to-one, so the gap is equal on both sides.
    if (gap > 0 && gap === newStart - previousNewEnd - 1) {
      // Pierre reserves the gap's rows just above the section: rows
      // unifiedLineStart - gap through unifiedLineStart - 1. Offset 1 is the first.
      // Without full source these lines classify as code, which flushes the stanza.
      for (let offset = 1; offset <= gap; offset++)
        appendContext(
          previousOldEnd + offset,
          previousNewEnd + offset,
          section.unifiedLineStart - gap + offset - 1,
        );
    } else if (
      // No gap rows to add: the sections touch, or the first section starts at line 1.
      // Both ranges are empty then, so nothing flushes. Only a malformed patch has
      // gaps that differ; it ends the stanza unless known source shows only imports.
      !onlyImports(oldSource, previousOldEnd + 1, oldStart - 1) ||
      !onlyImports(newSource, previousNewEnd + 1, newStart - 1)
    )
      flush();
    // Walk the section's rows with their old and new line numbers.
    let oldLine = oldStart;
    let newLine = newStart;
    let index = section.unifiedLineStart;
    for (const content of section.hunkContent) {
      if (content.type === "context") {
        for (let offset = 0; offset < content.lines; offset++) {
          const oldKind = oldSource.get(oldLine);
          const newKind = newSource.get(newLine);
          // Context is an import or blank only when both sides agree. An unknown
          // line (undefined on both sides) or a disagreement counts as code.
          append({
            index: index++,
            keys: [`LEFT:${oldLine++}`, `RIGHT:${newLine++}`],
            kind: oldKind === newKind ? (oldKind ?? "code") : "code",
            changed: false,
            known: false,
          });
        }
      } else {
        // Deletions render first, then additions, each classified on its own side.
        for (let offset = 0; offset < content.deletions; offset++)
          append({
            index: index++,
            keys: [`LEFT:${oldLine}`],
            known: known?.has(`LEFT:${oldLine}`) ?? false,
            kind: oldSource.get(oldLine++) ?? "code",
            changed: true,
          });
        for (let offset = 0; offset < content.additions; offset++)
          append({
            index: index++,
            keys: [`RIGHT:${newLine}`],
            known: known?.has(`RIGHT:${newLine}`) ?? false,
            kind: newSource.get(newLine++) ?? "code",
            changed: true,
          });
      }
    }
    // The cursors now point one past the section's last line on each side.
    previousOldEnd = oldLine - 1;
    previousNewEnd = newLine - 1;
  }

  // Add the unchanged lines after the last section. With full source, `size` is the
  // file's line count, so the tail is the lines past the last section. I.e. a 40-line
  // file whose last section ends at line 12 has a tail of 28. Splitting contents that
  // end in a newline adds one empty line, which is a blank row and never extends a
  // group. Without full source the map holds only section lines, so `size` is at most
  // the last section line and the tail is 0 or less.
  const lastSection = file.hunks.at(-1);
  const oldTail = oldSource.size - previousOldEnd;
  const newTail = newSource.size - previousNewEnd;
  if (lastSection && oldTail > 0 && oldTail === newTail) {
    // The tail's rows start right after the last section's rows; offset 1 is the first.
    for (let offset = 1; offset <= oldTail; offset++)
      appendContext(
        previousOldEnd + offset,
        previousNewEnd + offset,
        lastSection.unifiedLineStart + lastSection.unifiedLineCount + offset - 1,
      );
  }
  flush();
  return groups;

  /** Classify unchanged context by both source coordinates, never by rendered HTML. */
  function appendContext(oldLine: number, newLine: number, index: number) {
    const oldKind = oldSource.get(oldLine);
    const newKind = newSource.get(newLine);
    append({
      index,
      keys: [`LEFT:${oldLine}`, `RIGHT:${newLine}`],
      kind: oldKind === newKind ? (oldKind ?? "code") : "code",
      changed: false,
      known: false,
    });
  }

  /** A stanza may span multiple hunks, but never crosses business code. */
  function append(row: ImportRow) {
    if (row.kind === "code") flush();
    else rows.push(row);
  }

  /**
   * Include changed trailing separators, but exclude other surrounding blanks and unchanged stanzas.
   *
   * `rows` holds only import and blank rows, because `append` flushes on code.
   * `first` and `last` are positions in `rows`, not unified rows. I.e. rows
   * [blank, changed import, import, changed blank, blank] give first 1, last 2,
   * then last 3 after taking the changed blank. The group covers positions 1–3
   * and has 1 change.
   */
  function flush() {
    // `first` is the first import, or -1 when the stanza has only blanks. Start at a known hunk's own
    // blank line, because the import above it may be context that looks like code.
    const first = rows.findIndex((row) => row.kind === "import" || row.known);
    // `last` is the last import, or -1 when there is none.
    let last = rows.length - 1;
    while (last >= 0 && rows[last].kind !== "import") last--;
    // Import hunks own their trailing changed blanks; fold those too
    // so navigation and completion do not treat the separator as a code change.
    // Every row after `last` is a blank, so this takes changed blanks until an unchanged one.
    while (last >= 0 && last + 1 < rows.length && rows[last + 1].changed) last++;
    const stanza = first < 0 ? [] : rows.slice(first, last + 1);
    // Only changed imports make a group; changed blanks alone do not.
    const changes = stanza.filter((row) => row.changed && row.kind === "import").length;
    if (changes) {
      const start = stanza[0].index;
      const section = file.hunks[0];
      groups.push({
        start,
        end: stanza.at(-1)!.index,
        changes,
        keys: stanza.flatMap((row) => row.keys),
        // The group is at the top of the file: it starts at or above the first
        // section's first row, and every line above that section is an import or blank.
        // Callers pass this as `includeLeadingContext`, so the fold also covers
        // the collapsed lines above the first section. Unknown lines
        // in a partial patch are not imports, so only a section at line 1 or full
        // source can qualify.
        leading:
          start <= section.unifiedLineStart &&
          onlyImports(oldSource, 1, firstLine(section.deletionStart, section.deletionCount) - 1) &&
          onlyImports(newSource, 1, firstLine(section.additionStart, section.additionCount) - 1),
      });
    }
    rows = [];
  }
}

/** Classify complete sources when available, otherwise only each supplied patch segment. */
function sourceLines(file: FileDiffMetadata, side: "old" | "new", contents?: string): SourceLines {
  const result: SourceLines = new Map();
  const lines = side === "old" ? file.deletionLines : file.additionLines;
  if (contents !== undefined || !file.isPartial) {
    classifyLines(result, contents === undefined ? lines : contents.split(/\r?\n/), 1, file.name);
  } else {
    for (const section of file.hunks) {
      const start = side === "old" ? section.deletionLineIndex : section.additionLineIndex;
      const count = side === "old" ? section.deletionCount : section.additionCount;
      classifyLines(
        result,
        lines.slice(start, start + count),
        side === "old" ? section.deletionStart : section.additionStart,
        file.name,
      );
    }
  }
  return result;
}

/** Use syntax nodes instead of guessing whether braces, comments, or strings are imports. */
function classifyLines(result: SourceLines, lines: string[], start: number, name: string) {
  const imports = importLines(lines, name);
  for (const [index, text] of lines.entries())
    result.set(start + index, imports.has(index) ? "import" : text.trim() ? "code" : "blank");
}

/**
 * Recognize complete imports in a full source or an incomplete patch fragment.
 *
 * A partial patch's @@ sections can start in the middle of unrelated syntax. If whole-fragment
 * parsing fails, isolate only syntactically complete static import declarations.
 */
function importLines(lines: string[], name: string): Set<number> {
  const result = new Set<number>();
  const program = parseSource(lines, name);
  if (program) {
    for (const node of program.body) {
      if (
        (node.type === "ImportDeclaration" || node.type === "TSImportEqualsDeclaration") &&
        node.loc
      ) {
        for (let line = node.loc.start.line - 1; line < node.loc.end.line; line++) result.add(line);
      }
    }
    return result;
  }
  for (let start = 0; start < lines.length; start++) {
    // A declaration starts with `import` and a space, quote, `{` or `*`, which skips `import(`.
    if (!/^\s*import(?=\s|['"{*])/.test(lines[start])) continue;
    // Grow the slice one line at a time until it parses as a single import.
    for (let end = start; end < lines.length; end++) {
      // Another import began before this one parsed, so this one is incomplete.
      // The outer loop moves on and tries the next import on its own.
      if (end > start && /^\s*import\b/.test(lines[end])) break;
      // Parse only at lines that could end a declaration: a closing quote, `;`,
      // `}` or `)` (as in `import x = require("x")`), then an optional `//` comment.
      if (!/['";})]\s*(?:\/\/.*)?$/.test(lines[end].trim())) continue;
      const candidate = parseSource(lines.slice(start, end + 1), name)?.body[0];
      if (
        (candidate?.type !== "ImportDeclaration" &&
          candidate?.type !== "TSImportEqualsDeclaration") ||
        !candidate.loc
      )
        continue;
      // `loc` lines are 1-based within the slice. I.e. a three-line import at
      // index 5 ends on slice line 3, so `last` is 7. Resume scanning after it.
      const last = start + candidate.loc.end.line - 1;
      for (let line = start; line <= last; line++) result.add(line);
      start = last;
      break;
    }
  }
  return result;
}

/**
 * The parsed program, or undefined when the lines don't parse, so uncertain rows are never folded.
 */
function parseSource(lines: string[], name: string) {
  try {
    return parse(lines.map((line) => line.replace(/\r?\n$/, "")).join("\n"), {
      sourceType: "module",
      plugins: /\.tsx$/i.test(name)
        ? ["typescript", "jsx", "decorators"]
        : ["typescript", "decorators"],
    }).program;
  } catch {
    return undefined;
  }
}

/**
 * The first line an @@ section covers on one side.
 *
 * When a side has no lines, the header names the line before the change on that side, so
 * the section starts one line later.
 * I.e. `@@ -5,0 +6,2 @@` inserts after old line 5, so its old side starts at 6 and the
 * old lines 1–5 are all above it. `@@ -0,0 +1,2 @@` in a new file starts at old line 1.
 */
function firstLine(start: number, count: number): number {
  return count ? start : start + 1;
}

/** Omitted code is never assumed to be an import just because both ends are imports. */
function onlyImports(source: SourceLines, start: number, end: number): boolean {
  for (let line = start; line <= end; line++) {
    const kind = source.get(line);
    if (kind !== "import" && kind !== "blank") return false;
  }
  return true;
}
