import { beforeAll, describe, expect, test } from "bun:test";
import { hydratePartialDiff, type FileDiffMetadata } from "@pierre/diffs";
import {
  changeStarts,
  closestDiffLine,
  lineLocation,
  lineText,
  nextHunk,
  unreviewedCandidates,
} from "../../src/navigation";
import { parseInput } from "../../src/patches";
import { identifyChanges } from "../../shared/changeProgress";

describe("navigation", () => {
  let files: FileDiffMetadata[];
  beforeAll(async () => {
    files = parseInput(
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
    const position = { fileIndex: 1, hunkIndex: changeStarts(files[1]).length - 1 };

    // When navigating forward
    const next = nextHunk(files, position, 1);

    // Then the position stays at the end
    expect(next).toEqual(position);
  });

  test("skips mode-only files when looking for a hunk", () => {
    // Given a mode-only change between two files with text hunks
    const modeOnly = parseInput(
      "diff --git a/script.sh b/script.sh\nold mode 100644\nnew mode 100755\n",
    );
    const review = [files[0], ...modeOnly, files[1]];

    // When advancing from the first file's last hunk
    const next = nextHunk(
      review,
      { fileIndex: 0, hunkIndex: changeStarts(files[0]).length - 1 },
      1,
    );

    // Then the next file with a text hunk is selected
    expect(next).toEqual({ fileIndex: 2, hunkIndex: 0 });
  });

  test("separates edits inside one Git hunk and focuses their new code", async () => {
    // Given the demo's three separate edits within a single @@ hunk
    const demo = parseInput(
      await Bun.file(new URL("../../fixtures/demo.diff", import.meta.url)).text(),
    );

    // When navigation stops are calculated
    const starts = changeStarts(demo[0]);

    // Then each stop points to the first added row after its deletions
    expect(starts).toEqual([3, 10, 17]);
  });

  test("removal-only changes focus the first deleted row", () => {
    // Given a patch containing only a removed line
    const removed = parseInput(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1 @@\n const keep = 1;\n-const remove = 2;\n",
    );

    // When navigation stops are calculated
    const starts = changeStarts(removed[0]);

    // Then the deletion itself is the navigation stop
    expect(starts).toEqual([1]);
  });

  test("inline comments use new-file numbers after deleted rows", async () => {
    // Given the demo where unified row 10 is new line 8
    const demo = parseInput(
      await Bun.file(new URL("../../fixtures/demo.diff", import.meta.url)).text(),
    );

    // When the focused renderer row is mapped to a GitHub location
    const location = lineLocation(demo[0], 10);

    // Then the new-file coordinate is preserved
    expect(location).toEqual({ path: "src/reviews.ts", line: 8, side: "RIGHT" });
  });

  test("deleted lines map to old-file comment coordinates", async () => {
    // Given a deleted row in the demo
    const demo = parseInput(
      await Bun.file(new URL("../../fixtures/demo.diff", import.meta.url)).text(),
    );

    // When its comment location is calculated
    const location = lineLocation(demo[0], 8);

    // Then the old-file coordinate is used
    expect(location).toEqual({ path: "src/reviews.ts", line: 8, side: "LEFT" });
  });

  test("expanded context retains its real new-file line number", () => {
    // Given omitted context before a changed line
    const partial = parseInput(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -3 +3 @@\n-old\n+new\n",
    )[0];
    const full = hydratePartialDiff("clone", partial, {
      oldFile: { name: "a.ts", contents: "first\nsecond\nold\nlast\n" },
      newFile: { name: "a.ts", contents: "first\nsecond\nnew\nlast\n" },
    });

    // When a newly revealed context row is selected
    const location = lineLocation(full, 1);

    // Then it maps to the original file rather than a compact patch offset
    expect(location).toEqual({ path: "a.ts", line: 2, side: "RIGHT" });
  });

  test("approximate navigation keeps a line included in a current hunk", () => {
    // Given an outdated coordinate that still falls inside the patch
    const file = parseInput(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -10,3 +10,3 @@\n before\n-old\n+new\n after\n",
    )[0];

    // When locating the closest current line
    const location = closestDiffLine(file, { path: "a.ts", line: 11, side: "RIGHT" });

    // Then the same coordinate is used as a best-effort destination
    expect(location).toEqual({ path: "a.ts", line: 11, side: "RIGHT" });
  });

  test("approximate navigation chooses the nearest hunk across omitted context", () => {
    // Given an outdated line between two current hunks
    const file = parseInput(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -10 +10 @@\n-old first\n+new first\n@@ -45 +45 @@\n-old last\n+new last\n",
    )[0];

    // When locating a nearby destination
    const location = closestDiffLine(file, { path: "a.ts", line: 42, side: "RIGHT" });

    // Then navigation clamps to the nearer hunk rather than loading unchanged source
    expect(location).toEqual({ path: "a.ts", line: 45, side: "RIGHT" });
  });

  test("approximate navigation clamps beyond EOF on the original side", () => {
    // Given an outdated deletion coordinate beyond the current file's hunks
    const file = parseInput(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -10,2 +20 @@\n-old first\n-old last\n+new\n",
    )[0];

    // When locating its nearest old-side destination
    const location = closestDiffLine(file, { path: "a.ts", line: 100, side: "LEFT" });

    // Then the last deletion is used rather than the unrelated new-side number
    expect(location).toEqual({ path: "a.ts", line: 11, side: "LEFT" });
  });

  test("approximate navigation falls back to the available side of a deleted file", () => {
    // Given a deleted file with no new-side lines
    const file = parseInput(
      "diff --git a/a.ts b/a.ts\ndeleted file mode 100644\n--- a/a.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-first\n-last\n",
    )[0];

    // When an outdated new-side coordinate is used
    const location = closestDiffLine(file, { path: "a.ts", line: 2, side: "RIGHT" });

    // Then the remaining old-side line is a usable destination
    expect(location).toEqual({ path: "a.ts", line: 2, side: "LEFT" });
  });

  test("approximate navigation leaves hunkless files without a line target", () => {
    // Given a mode-only file still present in the review
    const file = parseInput(
      "diff --git a/script.sh b/script.sh\nold mode 100644\nnew mode 100755\n",
    )[0];

    // When resolving its outdated comment coordinate
    const location = closestDiffLine(file, { path: "script.sh", line: 50, side: "RIGHT" });

    // Then the caller can open just the file without requesting an invalid line
    expect(location).toBeUndefined();
  });

  test("replacement navigation skips blank and whitespace-only additions", () => {
    // Given a replacement with two blank additions before its new code
    const file = parseInput(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,3 @@\n-old();\n+\n+ \t\n+newCode();\n",
    )[0];

    // When navigation stops are calculated
    const starts = changeStarts(file);

    // Then the first non-blank addition is selected rather than a blank or deletion
    expect(starts).toEqual([3]);
  });

  test("addition-only navigation skips leading blank lines", () => {
    // Given a new file whose code follows a blank line
    const file = parseInput(
      "diff --git a/a.ts b/a.ts\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1,2 @@\n+\n+newCode();\n",
    )[0];

    // When navigation stops are calculated
    const starts = changeStarts(file);

    // Then navigation selects the code within the same block
    expect(starts).toEqual([1]);
  });

  test("removal-only navigation skips leading blank deletions", () => {
    // Given a removed file whose code follows whitespace-only lines
    const file = parseInput(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-\n- \t\n-old();\n",
    )[0];

    // When navigation stops are calculated
    const starts = changeStarts(file);

    // Then the first non-blank deletion is selected
    expect(starts).toEqual([2]);
  });

  test("blank-only blocks remain navigation stops", () => {
    // Given a blank-only addition retained by the caller's whitespace policy
    const file = parseInput(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,3 @@\n keep();\n+\n+ \t\n",
      true,
    )[0];

    // When navigation stops are calculated
    const starts = changeStarts(file);

    // Then the first blank is a fallback instead of escaping the block
    expect(starts).toEqual([1]);
  });

  test("block boundaries retain leading blanks for line selection", () => {
    // Given an addition whose code follows a blank row
    const file = parseInput(
      "diff --git a/a.ts b/a.ts\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1,2 @@\n+\n+newCode();\n",
    )[0];

    // When locating exact block boundaries rather than navigation targets
    const starts = changeStarts(file, false);

    // Then the leading blank still belongs to its block
    expect(starts).toEqual([0]);
  });

  test("review progress resumes at the first non-blank change line", async () => {
    // Given a new file with leading whitespace
    const files = parseInput(
      "diff --git a/a.ts b/a.ts\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1,3 @@\n+\n+ \t\n+newCode();\n",
    );

    // When review progress identifies the block's selected line
    const [block] = await identifyChanges(files);

    // Then resuming and follow-ups use the same non-blank target as navigation
    expect(block.selected).toBe(2);
  });

  test("source text uses compact patch offsets in later hunks", () => {
    // Given a partial patch with omitted source between its hunks
    const file = parseInput(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -10 +10 @@\n-old first\n+new first\n@@ -45 +45 @@\n-old last\n+  new last  \n",
    )[0];
    // When reading a line from the second hunk
    const text = lineText(file, { path: "a.ts", side: "RIGHT", line: 45 });
    // Then indentation and trailing spaces survive without a line ending
    expect(text).toBe("  new last  ");
  });

  test("source text reads deletions from the old file", () => {
    // Given a replacement in a partial patch
    const file = parseInput(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -10 +20 @@\n-\told();\n+new();\n",
    )[0];
    // When reading its old-side line
    const text = lineText(file, { path: "a.ts", side: "LEFT", line: 10 });
    // Then the deleted source is returned rather than its replacement
    expect(text).toBe("\told();");
  });

  test("source text includes hydrated context outside the patch", () => {
    // Given full source loaded for a partial patch
    const partial = parseInput(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -3 +3 @@\n-old\n+new\n",
    )[0];
    const full = hydratePartialDiff("clone", partial, {
      oldFile: { name: "a.ts", contents: "first\nsecond\nold\nlast\n" },
      newFile: { name: "a.ts", contents: "first\nsecond\nnew\nlast\n" },
    });
    // When reading trailing context
    const text = lineText(full, { path: "a.ts", side: "RIGHT", line: 4 });
    // Then full-source offsets are used
    expect(text).toBe("last");
  });

  test("source text leaves omitted partial-patch lines unavailable", () => {
    // Given a patch that starts at line ten
    const file = parseInput(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -10 +10 @@\n-old\n+new\n",
    )[0];
    // When reading a line outside its included source
    const text = lineText(file, { path: "a.ts", side: "RIGHT", line: 1 });
    // Then no unrelated patch line is returned
    expect(text).toBeUndefined();
  });

  test("maps collapsed, changed and trailing rows to source lines", () => {
    // Given the hydrated two-hunk file from lineLocation's JSDoc example
    const partial = parseInput(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -3,2 +3,3 @@\n-old\n+new\n+new2\n last\n@@ -8 +9 @@\n-x\n+y\n",
    )[0];
    const full = hydratePartialDiff("clone", partial, {
      oldFile: { name: "a.ts", contents: "1\n2\nold\nlast\n5\n6\n7\nx\n9\n10\n" },
      newFile: { name: "a.ts", contents: "1\n2\nnew\nnew2\nlast\n5\n6\n7\ny\n9\n10\n" },
    });

    // When every unified row is mapped
    const locations = Array.from({ length: full.unifiedLineCount }, (_, index) => {
      const location = lineLocation(full, index)!;
      return `${location.side} ${location.line}`;
    });

    // Then deletions use old lines and everything else uses new lines
    expect(locations).toEqual([
      "RIGHT 1",
      "RIGHT 2",
      "LEFT 3",
      "RIGHT 3",
      "RIGHT 4",
      "RIGHT 5",
      "RIGHT 6",
      "RIGHT 7",
      "RIGHT 8",
      "LEFT 8",
      "RIGHT 9",
      "RIGHT 10",
      "RIGHT 11",
    ]);
  });

  test("next unreviewed from a file without blocks goes to a later file", () => {
    // Given unreviewed blocks in files 2 and 10
    const blocks = [reviewBlock(2, 0), reviewBlock(10, 0)];
    // When moving forward from file 8, which has no change blocks
    const candidates = unreviewedCandidates(blocks, { fileIndex: 8, hunkIndex: 0 }, 1);
    // Then file 10 is tried first, not the start of the review
    expect(candidates).toEqual([reviewBlock(10, 0), reviewBlock(2, 0)]);
  });

  test("previous unreviewed from a file without blocks goes to an earlier file", () => {
    // Given unreviewed blocks in files 2 and 10
    const blocks = [reviewBlock(2, 0), reviewBlock(10, 0)];
    // When moving backward from file 8, which has no change blocks
    const candidates = unreviewedCandidates(blocks, { fileIndex: 8, hunkIndex: 0 }, -1);
    // Then file 2 is tried first
    expect(candidates).toEqual([reviewBlock(2, 0), reviewBlock(10, 0)]);
  });

  test("completing a block tries the rest of its file before later files", () => {
    // Given three blocks in file 0 and one in file 1
    const blocks = [reviewBlock(0, 0), reviewBlock(0, 1), reviewBlock(0, 2), reviewBlock(1, 0)];
    // When the middle block of file 0 is completed
    const candidates = unreviewedCandidates(blocks, { fileIndex: 0, hunkIndex: 1 }, 1, true);
    // Then the later block, the earlier block, and then file 1 are tried
    expect(candidates).toEqual([reviewBlock(0, 2), reviewBlock(0, 0), reviewBlock(1, 0)]);
  });

  test("next unreviewed on the last block wraps to the start of the review", () => {
    // Given unreviewed blocks in files 0 and 1, and the cursor on file 2's only block
    const blocks = [reviewBlock(0, 0), reviewBlock(1, 0), reviewBlock(2, 0)];
    // When moving forward
    const candidates = unreviewedCandidates(blocks, { fileIndex: 2, hunkIndex: 0 }, 1);
    // Then the search continues from file 0
    expect(candidates).toEqual([reviewBlock(0, 0), reviewBlock(1, 0)]);
  });

  test("previous unreviewed on the first block wraps to the end of the review", () => {
    // Given unreviewed blocks in files 1 and 2, and the cursor on file 0's only block
    const blocks = [reviewBlock(0, 0), reviewBlock(1, 0), reviewBlock(2, 0)];
    // When moving backward
    const candidates = unreviewedCandidates(blocks, { fileIndex: 0, hunkIndex: 0 }, -1);
    // Then the search continues from the last file
    expect(candidates).toEqual([reviewBlock(2, 0), reviewBlock(1, 0)]);
  });
});

/** A change block's position in review order; navigation order reads nothing else. */
function reviewBlock(fileIndex: number, hunkIndex: number) {
  return { fileIndex, hunkIndex };
}
