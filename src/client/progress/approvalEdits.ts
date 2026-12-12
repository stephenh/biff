import { diffArrays, diffChars } from "diff";
import { normalizeIndentation } from "../../shared/diffs/hunkIdentity";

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
    if (part.removed) {
      // I.e. -2,+1 would silently lose one previously approved row.
      const next = parts[++index];
      if (!next?.added || next.count < part.count) return [];
      if (next.count > part.count) {
        // An edit beside an insertion looks like -1,+2. Only pair the old line if exactly
        // one of the new lines resembles it. Larger mixed runs need more than a local guess.
        if (part.count !== 1) return [];
        let paired = false;
        for (let i = 0; i < next.count; i++) {
          const changes = characterEdits(part.value[0], after[offset]);
          if (changes && paired) return [];
          if (changes) paired = true;
          edits.push(changes ? { offset, changes } : { offset });
          offset++;
        }
        if (!paired) return [];
        continue;
      }
      for (const old of part.value) {
        const changes = characterEdits(old, after[offset]);
        if (!changes) return [];
        edits.push({ offset, changes });
        offset++;
      }
    } else if (part.added) {
      for (let line = 0; line < part.count; line++) edits.push({ offset: offset++ });
    } else {
      offset += part.count;
    }
  }
  return edits;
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
