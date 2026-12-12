import { diffArrays, diffChars } from "diff";
import { normalizeIndentation } from "../../shared/diffs/hunkIdentity";

/**
 * One line added or edited since approval. A hunk can have several `ApprovalEdit` entries.
 *
 * Changing `set(1, 2)` to `set(3, 4)` produces one entry with two character edits.
 * Unchanged lines have no entry.
 */
export interface ApprovalEdit {
  /** Zero-based offset among the current hunk's additions. */
  offset: number;
  /** Omit changes when the entire line is new. */
  changes?: CharacterEdit[];
}

interface CharacterEdit {
  start: number;
  end: number;
  removed: string;
}

/**
 * Show the differences from the approved additions, or leave the entire hunk alone.
 *
 * A removed line has nowhere to put its strike. In that case even highlighting a separate
 * typo could mislead the reader into overlooking a removed guard. Reject the whole comparison.
 */
export function approvalEdits(before: string[], after: string[]): ApprovalEdit[] {
  // These limits favour small edits. Skip minified lines over 500 columns and give the line
  // diff at most 10 ms and 40 insertions or deletions (20 replaced lines).
  if ([...before, ...after].some((line) => line.length > 500)) return [];
  const parts = diffArrays(before.map(normalizeIndentation), after.map(normalizeIndentation), {
    maxEditLength: 40,
    timeout: 10,
  });
  if (!parts) return [];

  const edits: ApprovalEdit[] = [];
  let offset = 0;
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (!part.removed) {
      if (part.added) {
        for (let line = 0; line < part.count; line++) edits.push({ offset: offset + line });
      }
      offset += part.count;
      continue;
    }

    // A replacement is a removal followed by additions. I.e. -2,+1 would silently
    // lose one approved row, so we need at least as many new lines as old ones.
    const next = parts[++index];
    if (!next?.added || next.count < part.count) return [];
    const replacement = replacementEdits(part.value, after, offset, next.count);
    if (!replacement) return [];
    edits.push(...replacement);
    offset += next.count;
  }
  return edits;
}

/**
 * When both runs have the same number of lines, pair them in order.
 *
 * With extra lines, accept only one old line and one plausible match.
 * I.e. for -1,+2, either new line might be the edit. If both resemble the old line,
 * we can't tell which one to mark as a new row.
 */
function replacementEdits(old: string[], after: string[], start: number, count: number) {
  const hasInsertions = count > old.length;
  if (hasInsertions && old.length !== 1) return;

  const edits: ApprovalEdit[] = [];
  let paired = 0;
  for (let i = 0; i < count; i++) {
    const offset = start + i;
    const changes = characterEdits(hasInsertions ? old[0] : old[i], after[offset]);
    if (changes) {
      if (hasInsertions && paired) return;
      paired++;
      edits.push({ offset, changes });
    } else {
      if (!hasInsertions) return;
      edits.push({ offset });
    }
  }
  if (paired === old.length) return edits;
}

/**
 * Express a small edit in current DOM columns, leaving an empty range for a pure deletion.
 *
 * I.e. `x = 10` to `x = 5` strikes "10" at column 4 and highlights [4,5). Count UTF-16
 * units rather than diff tokens because a single emoji can take two DOM columns.
 */
function characterEdits(old: string, line: string) {
  const current = normalizeIndentation(line);
  // Restore the current indentation. I.e. two leading spaces put the first token at column 2.
  let column = line.length - current.length;
  // Too many strikes obscure the code. Replacing a character costs two edits, so allow
  // about a third of a line to change, capped at 16 replacements even for long lines.
  const budget = Math.min(32, Math.floor((Math.max(old.length, current.length) * 2) / 3));
  const parts = diffChars(old, current, { maxEditLength: budget });
  if (!parts) return;
  const edits: CharacterEdit[] = [];
  for (const part of parts) {
    if (part.removed) {
      edits.push({ start: column, end: column, removed: part.value });
      continue;
    }
    const end = column + part.value.length;
    if (part.added) {
      const last = edits.at(-1);
      if (last?.start === column) last.end = end;
      else edits.push({ start: column, end, removed: "" });
    }
    column = end;
  }
  return edits;
}
