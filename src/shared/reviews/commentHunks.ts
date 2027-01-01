import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import {
  identifyHunks,
  matchesHunk,
  normalizeIndentation,
  type RenderedHunk,
} from "../diffs/hunkIdentity";
import { hideWhitespace } from "../diffs/hideWhitespace";
import { splitSemanticChanges } from "../diffs/semanticChanges";
import type { PendingComment } from "./pendingReviews";
import type { ReviewThread } from "./reviewThreads";
import type { LocalSnapshot } from "../workingCopies/workingCopies";

export interface CommentHunks {
  files: FileDiffMetadata[];
  hunks: RenderedHunk[];
}

/** Use the same semantic hunk fingerprints as Biff's review marks, on both client and server. */
export async function commentHunks(patch: string): Promise<CommentHunks> {
  const files = splitSemanticChanges(
    parsePatchFiles(hideWhitespace(patch), undefined, true).flatMap((entry) => entry.files),
  );
  return { files, hunks: await identifyHunks(files) };
}

/**
 * Remember the selected line relative to its edit, not its commit or absolute line number.
 *
 * Returns the comment unchanged when no edit or patch text can anchor it. I.e. a
 * RIGHT comment on line 12, in a Git @@ section with edits starting at new lines 10 and
 * 20, anchors to the first edit with offset 2.
 */
export function anchorComment(
  diff: CommentHunks,
  comment: PendingComment,
  endLine = comment.line,
): PendingComment {
  const file = diff.files.find((entry) => entry.name === comment.path);
  if (!file) return comment;
  // Find the @@ section whose lines on the comment's side include the comment's line.
  const side = comment.side === "LEFT" ? "deletion" : "addition";
  const section = file.hunks.find(
    (entry) =>
      comment.line >= entry[`${side}Start`] &&
      comment.line < entry[`${side}Start`] + entry[`${side}Count`],
  );
  if (!section) return comment;

  // Context lines use the nearest edit in their @@ section. The selected text must
  // still agree apart from indentation; a changed context line is not a safe attachment.
  // The section's edits are the hunks whose unified rows fall inside the section's rows.
  const hunks = diff.hunks.filter(
    (hunk) =>
      hunk.path === comment.path &&
      hunk.start >= section.unifiedLineStart &&
      hunk.end < section.unifiedLineStart + section.unifiedLineCount,
  );
  // Nearest first, by distance from the comment's line to each edit's first line
  // on the same side. The sort is stable, so the earlier edit wins a tie.
  hunks.sort(
    (a, b) =>
      Math.abs(comment.line - startLine(a, comment.side)) -
      Math.abs(comment.line - startLine(b, comment.side)),
  );
  const hunk = hunks[0];
  const text = rangeText(file, comment.side, comment.line, endLine - comment.line + 1);
  // `text` is undefined when a multi-line selection runs past the section's lines.
  // `!hunk` is only a guard: `hideWhitespace` drops @@ sections without an edit.
  if (!hunk || text === undefined) return comment;
  return {
    ...comment,
    anchor: {
      // Only the identity, not the rendered hunk's navigation coordinates.
      hunk: {
        path: hunk.path,
        hash: hunk.hash,
        oldLine: hunk.oldLine,
        newLine: hunk.newLine,
        duplicate: hunk.duplicate,
      },
      // Negative when the comment sits on context above the edit.
      offset: comment.line - startLine(hunk, comment.side),
      text,
      ...(endLine > comment.line ? { lineCount: endLine - comment.line + 1 } : {}),
    },
  };
}

/**
 * Where a comment belongs in the current diff, or undefined when Biff can't place it.
 *
 * It follows the comment's hunk when exactly one hunk matches. Otherwise it looks for the comment's
 * selected text, unchanged, elsewhere in the same file.
 */
export function followComment(
  diff: CommentHunks,
  comment: PendingComment,
): PendingComment | undefined {
  const anchor = comment.anchor;
  if (!anchor) return;
  const matches = diff.hunks.filter((hunk) => matchesHunk(anchor.hunk, hunk));
  if (matches.length !== 1) return recoverComment(diff, comment);
  const hunk = matches[0];
  // I.e. a RIGHT comment at line 11 in an edit starting at 10 has offset 1;
  // moving that edit to line 40 places the same comment at line 41.
  const line = startLine(hunk, comment.side) + anchor.offset;
  const file = diff.files[hunk.fileIndex];
  const text = rangeText(file, comment.side, line, anchor.lineCount ?? 1);
  if (text === undefined || normalizeIndentation(text) !== normalizeIndentation(anchor.text))
    return recoverComment(diff, comment);
  return anchorComment(
    diff,
    { ...comment, path: hunk.path, line },
    line + (anchor.lineCount ?? 1) - 1,
  );
}

/**
 * Place a thread on a comparison without changing the lines the reader originally selected.
 *
 * I.e. a two-line selection that moves to line 40 ends at 41. An unmatched thread keeps its
 * original range so the reader can still see where it started.
 */
export function threadAttachment(
  diff: CommentHunks,
  original: ReviewThread["anchor"],
  hunk: ReviewThread["hunk"],
  commitId: string,
  baseCommitId: string,
): NonNullable<ReviewThread["attachment"]> {
  const followed = followComment(diff, { ...original, body: "", anchor: hunk });
  return {
    path: followed?.path ?? original.path,
    side: original.side,
    line: followed?.line ?? original.line,
    endLine: followed ? followed.line + (hunk?.lineCount ?? 1) - 1 : original.endLine,
    commitId,
    baseCommitId,
    matched: Boolean(followed),
  };
}

/** Only parse a session's patch when a saved thread can follow its code from another snapshot. */
export function needsSessionMatch(threads: ReviewThread[], snapshot: LocalSnapshot): boolean {
  return threads.some(
    (thread) =>
      thread.kind === "biff" && !thread.discarded && thread.hunk && !onSnapshot(thread, snapshot),
  );
}

/** Show a thread on the session's diff without overwriting its location on a linked PR. */
export function sessionThread(
  thread: ReviewThread,
  snapshot: LocalSnapshot,
  diff?: CommentHunks | null,
): ReviewThread {
  // An exact snapshot needs no match, even for lines outside the patch in expanded context.
  if (!diff || !thread.hunk || onSnapshot(thread, snapshot))
    return { ...thread, attachment: undefined };
  // A root commit has no base. Local comparisons use the empty string for its base ID.
  return {
    ...thread,
    attachment: threadAttachment(
      diff,
      thread.anchor,
      thread.hunk,
      snapshot.selected.commit_id,
      snapshot.base?.commit_id ?? "",
    ),
  };
}

/** Both sides of the original comparison must match before we can reuse a line number. */
function onSnapshot(thread: ReviewThread, snapshot: LocalSnapshot) {
  return (
    thread.anchor.commitId === snapshot.selected.commit_id &&
    thread.anchor.baseCommitId === snapshot.base?.commit_id
  );
}

/** Neighboring edits may change a fingerprint without changing the commented code. */
function recoverComment(diff: CommentHunks, comment: PendingComment): PendingComment | undefined {
  const anchor = comment.anchor!;
  // Blank lines and punctuation alone cannot identify code after an edit moves.
  if (!/[\p{L}\p{N}]/u.test(anchor.text)) return;
  const files = diff.files.filter(
    (file) => file.name === comment.path || file.prevName === comment.path,
  );
  const candidates = new Map<string, PendingComment>();
  const side = comment.side === "LEFT" ? "deletion" : "addition";
  for (const file of files)
    for (const section of file.hunks) {
      for (
        let line = section[`${side}Start`];
        line < section[`${side}Start`] + section[`${side}Count`];
        line++
      ) {
        if (rangeText(file, comment.side, line, anchor.lineCount ?? 1) !== anchor.text) continue;
        candidates.set(
          `${file.name}:${line}`,
          anchorComment(
            diff,
            { ...comment, path: file.name, line },
            line + (anchor.lineCount ?? 1) - 1,
          ),
        );
      }
    }
  // Absolute line proximity must not choose between two identical occurrences.
  return candidates.size === 1 ? candidates.values().next().value : undefined;
}

/** Offsets use the chosen side even for a mixed deletion/addition hunk. */
function startLine(hunk: RenderedHunk, side: PendingComment["side"]): number {
  return side === "LEFT" ? hunk.oldLine : hunk.newLine;
}

/** Require an actual line in the pinned patch, including for context-line attachments. */
function lineText(
  file: FileDiffMetadata,
  side: PendingComment["side"],
  line: number,
): string | undefined {
  const key = side === "LEFT" ? "deletion" : "addition";
  const section = file.hunks.find(
    (entry) => line >= entry[`${key}Start`] && line < entry[`${key}Start`] + entry[`${key}Count`],
  );
  // The @@ section's first line sits at `LineIndex` in the side's line array; count forward
  // from there. This works for a partial patch, whose array holds only patch lines.
  // I.e. a second section `@@ -45 +45 @@` whose new lines start at index 1 reads line 45
  // from index 1 + 45 - 45 = 1. Lines outside every section return undefined.
  return section
    ? file[`${key}Lines`][section[`${key}LineIndex`] + line - section[`${key}Start`]]
    : undefined;
}

/** Ranges must retain every selected line, not merely their first or last endpoint. */
function rangeText(
  file: FileDiffMetadata,
  side: PendingComment["side"],
  start: number,
  count: number,
): string | undefined {
  const lines: string[] = [];
  for (let offset = 0; offset < count; offset++) {
    const text = lineText(file, side, start + offset);
    if (text === undefined) return;
    lines.push(text);
  }
  return lines.join("");
}
