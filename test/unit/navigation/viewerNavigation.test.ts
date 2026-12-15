import { beforeAll, describe, expect, test } from "bun:test";
import type { FileDiffMetadata } from "@pierre/diffs";
import { hunkStarts } from "../../../src/client/navigation/navigation";
import {
  anchorContext,
  cursorHunk,
  followUpStep,
  goToHunk,
  initialNavigation,
  initialReviewStop,
  leaveFoldedImport,
  moveHunk,
  nextHunk,
  nextReadableRow,
  nextUnreviewed,
  openFile,
  openFollowUp,
  placeCursor,
  requestLine,
  resolve,
  selectRow,
  unreviewedCandidates,
  updateReveal,
  type ReviewStructure,
  type ViewerNavigation,
} from "../../../src/client/navigation/viewerNavigation";
import { importGroupId, importGroups } from "../../../src/client/folds/importFolds";
import type { FollowUpTarget } from "../../../src/client/progress/FollowUpList";
import { parsePatch } from "../../../src/client/viewer/patches";
import { identifyHunks, type RenderedHunk } from "../../../src/shared/diffs/hunkIdentity";
import type { ThreadFollowUp } from "../../../src/shared/progress/followUps";

describe("viewerNavigation", () => {
  let files: FileDiffMetadata[];
  beforeAll(async () => {
    files = parsePatch(
      await Bun.file(new URL("../../fixtures/graphql-service-9658.diff", import.meta.url)).text(),
    );
  });

  test("stops at the start of a review", () => {
    // Given the first hunk of the first file
    const position = { fileIndex: 0, hunkIndex: 0 };

    // When navigating backward
    const next = nextHunk(files, position, -1);

    // Then the position stays at the start
    expect(next).toEqual(position);
  });

  test("stops at the end of a review", () => {
    // Given the last hunk of the last file
    const position = { fileIndex: 1, hunkIndex: hunkStarts(files[1]).length - 1 };

    // When navigating forward
    const next = nextHunk(files, position, 1);

    // Then the position stays at the end
    expect(next).toEqual(position);
  });

  test("skips mode-only files when looking for a hunk", () => {
    // Given a mode-only change between two files with text hunks
    const modeOnly = parsePatch(
      "diff --git a/script.sh b/script.sh\nold mode 100644\nnew mode 100755\n",
    );
    const review = [files[0], ...modeOnly, files[1]];

    // When advancing from the first file's last hunk
    const next = nextHunk(review, { fileIndex: 0, hunkIndex: hunkStarts(files[0]).length - 1 }, 1);

    // Then the next file with a text hunk is selected
    expect(next).toEqual({ fileIndex: 2, hunkIndex: 0 });
  });

  test("next unreviewed from a file without hunks goes to a later file", () => {
    // Given unreviewed hunks in files 2 and 10
    const hunks = [renderedHunk(2, 0), renderedHunk(10, 0)];
    // When moving forward from file 8, which has no hunks
    const candidates = unreviewedCandidates(hunks, { fileIndex: 8, hunkIndex: 0 }, 1);
    // Then file 10 is tried first, not the start of the review
    expect(candidates).toEqual([renderedHunk(10, 0), renderedHunk(2, 0)]);
  });

  test("previous unreviewed from a file without hunks goes to an earlier file", () => {
    // Given unreviewed hunks in files 2 and 10
    const hunks = [renderedHunk(2, 0), renderedHunk(10, 0)];
    // When moving backward from file 8, which has no hunks
    const candidates = unreviewedCandidates(hunks, { fileIndex: 8, hunkIndex: 0 }, -1);
    // Then file 2 is tried first
    expect(candidates).toEqual([renderedHunk(2, 0), renderedHunk(10, 0)]);
  });

  test("completing a hunk tries the rest of its file before later files", () => {
    // Given three hunks in file 0 and one in file 1
    const hunks = [renderedHunk(0, 0), renderedHunk(0, 1), renderedHunk(0, 2), renderedHunk(1, 0)];
    // When the middle hunk of file 0 is completed
    const candidates = unreviewedCandidates(hunks, { fileIndex: 0, hunkIndex: 1 }, 1, true);
    // Then the later hunk, the earlier hunk, and then file 1 are tried
    expect(candidates).toEqual([renderedHunk(0, 2), renderedHunk(0, 0), renderedHunk(1, 0)]);
  });

  test("next unreviewed on the last hunk wraps to the start of the review", () => {
    // Given unreviewed hunks in files 0 and 1, and the cursor on file 2's only hunk
    const hunks = [renderedHunk(0, 0), renderedHunk(1, 0), renderedHunk(2, 0)];
    // When moving forward
    const candidates = unreviewedCandidates(hunks, { fileIndex: 2, hunkIndex: 0 }, 1);
    // Then the search continues from file 0
    expect(candidates).toEqual([renderedHunk(0, 0), renderedHunk(1, 0)]);
  });

  test("previous unreviewed on the first hunk wraps to the end of the review", () => {
    // Given unreviewed hunks in files 1 and 2, and the cursor on file 0's only hunk
    const hunks = [renderedHunk(0, 0), renderedHunk(1, 0), renderedHunk(2, 0)];
    // When moving backward
    const candidates = unreviewedCandidates(hunks, { fileIndex: 0, hunkIndex: 0 }, -1);
    // Then the search continues from the last file
    expect(candidates).toEqual([renderedHunk(2, 0), renderedHunk(1, 0)]);
  });
  test("opens at the first hunk that needs review", () => {
    // Given a.ts is reviewed and b.ts has two hunks, the first already reviewed
    const hunks = [hunk(0, 0), hunk(1, 0), hunk(1, 1)];
    const reviewedHunks = new Set([hunks[1]]);

    // When the review chooses where to open
    const stop = initialReviewStop({
      reviewed: [true, false],
      hunks,
      needsReview: (entry) => !reviewedHunks.has(entry),
    });

    // Then it opens at b.ts's second hunk
    expect(stop).toEqual({ fileIndex: 1, hunk: hunks[2] });
  });

  test("stays in the file the URL names", () => {
    // Given unreviewed hunks in a.ts and b.ts
    const hunks = [hunk(0, 0), hunk(1, 0)];

    // When the URL names b.ts
    const stop = initialReviewStop({ reviewed: [false, false], hunks, routeFile: 1, needsReview });

    // Then the review resumes in b.ts
    expect(stop).toEqual({ fileIndex: 1, hunk: hunks[1] });
  });

  test("opens a file without text hunks when only it needs review", () => {
    // Given a.ts is reviewed, and an image with no text hunks still needs review
    const hunks = [hunk(0, 0)];

    // When the review chooses where to open
    const stop = initialReviewStop({ reviewed: [true, false], hunks, needsReview });

    // Then it opens the image without a hunk
    expect(stop).toEqual({ fileIndex: 1, hunk: undefined });
  });

  test("chooses nothing when every file is reviewed", () => {
    // Given every file is reviewed
    const hunks = [hunk(0, 0), hunk(1, 0)];

    // When the review chooses where to open
    const stop = initialReviewStop({ reviewed: [true, true], hunks, needsReview });

    // Then it leaves the cursor where it is
    expect(stop).toEqual(undefined);
  });

  test("opening a file starts at its first hunk and hides revealed lines", async () => {
    // Given a reader in a.txt with deletions shown and a follow-up selected
    const review = await structureOf(parsePatch(twoFiles));
    const nav: ViewerNavigation = {
      ...updateReveal(initialNavigation(review.files, 0), { deletions: true }),
      followUp: "thread-1",
      seq: 3,
    };
    // When b.txt opens
    const next = openFile(nav, review, 1);
    // Then b.txt starts at its first addition with nothing revealed and the navigation counted
    expect(next).toEqual({
      ...initialNavigation(review.files, 1),
      scroll: { mode: "fileStart", id: 1 },
      seq: 4,
    });
  });

  test("a hunk in the same file keeps revealed lines", async () => {
    // Given a reader in a.txt with deletions shown
    const review = await structureOf(parsePatch(twoFiles));
    const nav = updateReveal(initialNavigation(review.files, 0), { deletions: true });
    // When the reader moves to a.txt's second hunk
    const next = goToHunk(nav, review, { fileIndex: 0, hunkIndex: 1 });
    // Then the deletions stay shown
    expect(next.reveal.deletions).toBe(true);
  });

  test("a hunk in another file hides revealed lines", async () => {
    // Given a reader in a.txt with deletions shown
    const review = await structureOf(parsePatch(twoFiles));
    const nav = updateReveal(initialNavigation(review.files, 0), { deletions: true });
    // When the reader moves to b.txt's hunk
    const next = goToHunk(nav, review, { fileIndex: 1, hunkIndex: 0 });
    // Then the deletions are hidden again
    expect(next.reveal.deletions).toBe(false);
  });

  test("outside a review, the next hunk after a file's last hunk is in the next file", async () => {
    // Given a reader on a.txt's last hunk outside a review
    const review = await structureOf(parsePatch(twoFiles));
    const nav = goToHunk(initialNavigation(review.files, 0), review, {
      fileIndex: 0,
      hunkIndex: 1,
    });
    // When the reader moves to the next hunk
    const next = moveHunk(nav, review, 1);
    // Then b.txt's addition is the cursor
    expect(next).toMatchObject({ fileIndex: 1, cursor: { path: "b.txt", line: 1, side: "RIGHT" } });
  });

  test("moving back stays put when only a folded import is above", async () => {
    // Given a reader on the code hunk after a folded import
    const review = await structureOf(parsePatch(importAndCode));
    const nav = goToHunk(initialNavigation(review.files, 0), review, {
      fileIndex: 0,
      hunkIndex: 1,
    });
    // When the reader moves to the previous hunk
    const next = moveHunk(nav, review, -1);
    // Then the cursor stays where it was
    expect(next).toBe(nav);
  });

  test("in a review, the next hunk skips a reviewed hunk", async () => {
    // Given a review whose second a.txt hunk is reviewed
    const diff = parsePatch(twoFiles);
    const hunks = await identifyHunks(diff);
    const review = await structureOf(diff, {
      hunks,
      progressReady: true,
      reviewed: (entry) => entry === hunks[1],
    });
    // When the reader moves to the next hunk from a.txt's first hunk
    const next = moveHunk(initialNavigation(diff, 0), review, 1);
    // Then b.txt's hunk is the cursor
    expect(next).toMatchObject({ fileIndex: 1, cursor: { path: "b.txt", line: 1 } });
  });

  test("completing a file's last hunk returns to its earlier unreviewed hunk", async () => {
    // Given a reader on a.txt's second hunk, with every hunk unreviewed
    const review = await structureOf(parsePatch(twoFiles), { progressReady: true });
    const nav = goToHunk(initialNavigation(review.files, 0), review, {
      fileIndex: 0,
      hunkIndex: 1,
    });
    // When the reader completes it
    const next = nextUnreviewed(nav, review, 1, [review.hunks[1]]);
    // Then a.txt's first addition is the cursor, before b.txt
    expect(next).toMatchObject({ fileIndex: 0, cursor: { path: "a.txt", line: 1, side: "RIGHT" } });
  });

  test("a context row below a hunk belongs to that hunk", async () => {
    // Given a reader in a.txt, whose hunks start at rows 0 and 9
    const review = await structureOf(parsePatch(twoFiles));
    // When the reader selects context row 5
    const next = selectRow(initialNavigation(review.files, 0), review, 5, "none");
    // Then the cursor is in the first hunk
    expect(cursorHunk(next, review)).toBe(0);
  });

  test("selecting the cursor's own row again keeps the same navigation", async () => {
    // Given a reader who clicked row 5
    const review = await structureOf(parsePatch(twoFiles));
    const nav = selectRow(initialNavigation(review.files, 0), review, 5, "none");
    // When the reader clicks row 5 again
    const next = selectRow(nav, review, 5, "none");
    // Then nothing changes, so React skips the render
    expect(next).toBe(nav);
  });

  test("line navigation steps over a collapsed deletion strip", () => {
    // Given a.txt's last context row, followed by a collapsed deletion at row 9
    const [file] = parsePatch(twoFiles);
    const deletion = { id: "fold", label: "", start: 9, end: 9, kind: "deletion" as const };
    // When the reader moves down a line
    const next = nextReadableRow(file, 8, 1, {
      foldedRanges: [{ ...deletion, expanded: false }],
      importGroups: [],
      expanded: new Set(),
      renderable: () => true,
    });
    // Then the addition after the deletion is selected
    expect(next).toBe(10);
  });

  test("line navigation stops at the top when only folded imports are above", () => {
    // Given the first row after a folded import
    const [file] = parsePatch(importAndCode);
    // When the reader moves up a line
    const next = nextReadableRow(file, 2, -1, {
      foldedRanges: [],
      importGroups: importGroups(file),
      expanded: new Set(),
      renderable: () => true,
    });
    // Then there is no row to move to
    expect(next).toBe(undefined);
  });

  test("a file's first scroll in a review resumes at its first unreviewed hunk", async () => {
    // Given a review whose first a.txt hunk is reviewed
    const diff = parsePatch(twoFiles);
    const hunks = await identifyHunks(diff);
    const review = await structureOf(diff, {
      hunks,
      progressReady: true,
      reviewed: (entry) => entry === hunks[0],
    });
    // When a.txt opens and its rows render for the first time
    const resolution = resolve(initialNavigation(diff, 0), review, true);
    // Then the cursor moves to the second hunk's addition
    expect(resolution.nav.cursor).toEqual({ path: "a.txt", line: 9, side: "RIGHT" });
  });

  test("a requested line that the rendered diff shows becomes the cursor", async () => {
    // Given a request for a.txt's context line 5
    const review = await structureOf(parsePatch(twoFiles));
    const line = { path: "a.txt", line: 5, side: "RIGHT" as const };
    const nav = requestLine(initialNavigation(review.files, 0), line, false);
    // When the rendered diff resolves it
    const resolution = resolve(nav, review, true);
    // Then the line is the cursor and nothing is requested
    expect(resolution.nav).toMatchObject({ cursor: line, request: undefined });
  });

  test("a requested line past the end of the file reports that the diff lacks it", async () => {
    // Given a request for a.txt's line 99, which doesn't exist
    const review = await structureOf(parsePatch(twoFiles));
    const line = { path: "a.txt", line: 99, side: "RIGHT" as const };
    const nav = requestLine(initialNavigation(review.files, 0), line, false);
    // When the rendered diff resolves it
    const resolution = resolve(nav, review, true);
    // Then the viewer explains why it can't select the line
    expect(resolution.error).toBe("That line is outside the context included in this diff.");
  });

  test("a requested unmodified line waits while full source loads", async () => {
    // Given a request for an unmodified line in a partial patch that can load full source
    const review = await structureOf(parsePatch(twoFiles), { canLoadSource: true });
    const line = { path: "a.txt", line: 20, side: "RIGHT" as const };
    const nav = requestLine(initialNavigation(review.files, 0), line, true);
    // When the partial diff tries to resolve it
    const resolution = resolve(nav, review, true);
    // Then the viewer waits for the hydrated diff
    expect(resolution.wait).toBe(true);
  });

  test("a requested line in a folded import group expands the group first", async () => {
    // Given a request for the replacement import on new line 1
    const review = await structureOf(parsePatch(importAndCode));
    const line = { path: "a.ts", line: 1, side: "RIGHT" as const };
    const nav = requestLine(initialNavigation(review.files, 0), line, false);
    // When the rendered diff resolves it
    const resolution = resolve(nav, review, true);
    // Then the import group that hides it expands
    expect(resolution.expandImport).toBe(importGroupId(review.openImportGroups()[0]));
  });

  test("a cursor in a folded import moves to the next hunk with code", async () => {
    // Given the cursor on a hunk hidden in a folded import
    const review = await structureOf(parsePatch(importAndCode));
    // When the cursor leaves the fold
    const next = leaveFoldedImport(initialNavigation(review.files, 0), review);
    // Then it is on the code hunk's addition
    expect(next?.cursor).toEqual({ path: "a.ts", line: 4, side: "RIGHT" });
  });

  test("a cursor in a folded import is hidden when the file only edits imports", async () => {
    // Given a file whose only hunk replaces an import
    const review = await structureOf(parsePatch(importOnly));
    // When the rendered diff resolves the cursor
    const resolution = resolve(initialNavigation(review.files, 0), review, true);
    // Then no line is left to show
    expect(resolution.hidden).toBe(true);
  });

  test("anchoring context asks for the cursor's own line", async () => {
    // Given a reader on a.txt's first addition
    const review = await structureOf(parsePatch(twoFiles));
    const nav = initialNavigation(review.files, 0);
    // When unmodified lines expand around it
    const next = anchorContext(nav, review);
    // Then the cursor's line is requested, so it stays put once full source loads
    expect(next.request).toEqual(nav.cursor);
  });

  test("a requested deleted line opens the nearby deletions", async () => {
    // Given a reader with deletions hidden
    const review = await structureOf(parsePatch(twoFiles));
    const nav = initialNavigation(review.files, 0);
    // When a search requests an old-side line
    const next = requestLine(nav, { path: "a.txt", line: 9, side: "LEFT" }, false);
    // Then the nearby deletions are shown
    expect(next.reveal).toEqual({ ...nav.reveal, deletions: true });
  });

  test("showing lines that are already shown keeps the same navigation", async () => {
    // Given a reader with deletions shown
    const review = await structureOf(parsePatch(twoFiles));
    const nav = updateReveal(initialNavigation(review.files, 0), { deletions: true });
    // When deletions are shown again
    const next = updateReveal(nav, { deletions: true });
    // Then nothing changes, so React skips the render
    expect(next).toBe(nav);
  });

  test("opening a hunk follow-up selects it and moves to its hunk", async () => {
    // Given a follow-up on b.txt's hunk
    const review = await structureOf(parsePatch(twoFiles));
    const target = review.hunks[2];
    // When the reader opens it
    const next = openFollowUp(initialNavigation(review.files, 0), review, {
      ...target,
      type: "hunk",
      head: "head",
      source: "local",
    });
    // Then the cursor is on that hunk and the follow-up is selected
    expect(next).toMatchObject({
      fileIndex: 1,
      cursor: { path: "b.txt", line: 1, side: "RIGHT" },
      followUp: `hunk:b.txt:${target.hash}:unique`,
    });
  });

  test("the next follow-up after the last one wraps to the first", async () => {
    // Given follow-ups on a.txt line 1 and b.txt line 1, with the second selected
    const review = await structureOf(parsePatch(twoFiles), {
      followUps: [threadTarget("first", 0, 1), threadTarget("second", 1, 1)],
    });
    const nav = { ...initialNavigation(review.files, 1), followUp: "second" };
    // When the reader asks for the next follow-up
    const next = followUpStep(nav, review, 1);
    // Then the first follow-up is chosen
    expect(next?.item).toMatchObject({ id: "first" });
  });

  test("the previous follow-up with none selected is the nearest above the cursor", async () => {
    // Given follow-ups on a.txt lines 1 and 9, and the cursor on b.txt
    const review = await structureOf(parsePatch(twoFiles), {
      followUps: [threadTarget("first", 0, 1), threadTarget("second", 0, 9)],
    });
    // When the reader asks for the previous follow-up
    const next = followUpStep(initialNavigation(review.files, 1), review, -1);
    // Then the follow-up on line 9 is chosen
    expect(next?.item).toMatchObject({ id: "second" });
  });

  test("placing the cursor on a line moves it there", async () => {
    // Given a reader at the top of a.txt
    const review = await structureOf(parsePatch(twoFiles));
    const nav = initialNavigation(review.files, 0);
    // When they stop editing with the caret on line 9
    const next = placeCursor(nav, { path: "a.txt", line: 9, side: "RIGHT" });
    // Then the review continues from that line
    expect(next.cursor).toEqual({ path: "a.txt", line: 9, side: "RIGHT" });
  });

  test("placing the cursor asks for no scroll", async () => {
    // Given a reader at the top of a.txt
    const review = await structureOf(parsePatch(twoFiles));
    const nav = initialNavigation(review.files, 0);
    // When they stop editing with the caret on line 9
    const next = placeCursor(nav, { path: "a.txt", line: 9, side: "RIGHT" });
    // Then the viewport stays where the reader left it
    expect(next.scroll).toEqual({ mode: "none", id: nav.scroll.id + 1 });
  });

  test("restoring an edited line keeps its offset after the diff loads", async () => {
    // Given the reader saved line 9 at 120 pixels below the top of the viewport
    const review = await structureOf(parsePatch(twoFiles));
    const line = { path: "a.txt", line: 9, side: "RIGHT" as const };
    const nav = requestLine(initialNavigation(review.files, 0), line, false, 120);
    // When the new viewer locates that line
    const next = resolve(nav, review, true).nav;
    // Then it can restore the original position instead of centering the line
    expect(next.scroll.offset).toBe(120);
  });
});

/**
 * `a.txt` changes lines 1 and 9, with context between, and `b.txt` changes its only line.
 *
 * a.txt's rows are: 0 deletes `one`, 1 adds `ONE`, 2–8 are context, 9 deletes `nine` and 10 adds
 * `NINE`. So its hunks start at rows 0 and 9, and their first additions are rows 1 and 10.
 */
const twoFiles = [
  "diff --git a/a.txt b/a.txt",
  "--- a/a.txt",
  "+++ b/a.txt",
  "@@ -1,9 +1,9 @@",
  "-one",
  "+ONE",
  ...["two", "three", "four", "five", "six", "seven", "eight"].map((line) => ` ${line}`),
  "-nine",
  "+NINE",
  "diff --git a/b.txt b/b.txt",
  "--- a/b.txt",
  "+++ b/b.txt",
  "@@ -1 +1 @@",
  "-x",
  "+X",
  "",
].join("\n");

/** `a.ts` replaces an import in rows 0–1, then changes code in rows 4–5. */
const importAndCode = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1,4 +1,4 @@",
  '-import { A } from "a";',
  '+import { B } from "b";',
  " const x = 1;",
  " const z = 1;",
  "-const y = 1;",
  "+const y = 2;",
  "",
].join("\n");

/** `a.ts` replaces an import and changes nothing else. */
const importOnly = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1,2 +1,2 @@",
  '-import { A } from "a";',
  '+import { B } from "b";',
  " const x = 1;",
  "",
].join("\n");

/** The structure of a diff outside a review, open at its first file; `change` overrides it. */
async function structureOf(
  files: FileDiffMetadata[],
  change: Partial<ReviewStructure> = {},
): Promise<ReviewStructure> {
  return {
    files,
    rendered: (fileIndex) => files[fileIndex],
    canLoadSource: false,
    hunks: await identifyHunks(files),
    progressReady: false,
    reviewed: () => false,
    importGroups: (fileIndex) => importGroups(files[fileIndex]),
    openImportGroups: () => importGroups(files[0]),
    expandedImports: () => new Set(),
    followUps: [],
    ...change,
  };
}

/** A thread follow-up placed at a file and line. */
function threadTarget(id: string, fileIndex: number, line: number): FollowUpTarget {
  const item: ThreadFollowUp = {
    type: "thread",
    id,
    label: id,
    location: { path: "a.txt", line, side: "RIGHT" },
  };
  return { item, fileIndex, line };
}

/** Every change needs review. */
function needsReview(): boolean {
  return true;
}

/** A text hunk at a file and hunk index, ten rows apart. */
function hunk(fileIndex: number, hunkIndex: number): RenderedHunk {
  return {
    path: `file${fileIndex}.ts`,
    hash: `${fileIndex}:${hunkIndex}`,
    oldLine: hunkIndex + 1,
    newLine: hunkIndex + 1,
    duplicate: false,
    fileIndex,
    hunkIndex,
    start: hunkIndex * 10,
    end: hunkIndex * 10 + 1,
    selected: hunkIndex * 10,
  };
}

/** A hunk's position in review order; navigation order reads nothing else. */
function renderedHunk(fileIndex: number, hunkIndex: number) {
  return { fileIndex, hunkIndex };
}
