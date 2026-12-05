import { describe, expect, it } from "bun:test";
import type { ChangeBlock } from "../../shared/changeProgress";
import { initialReviewStop } from "../../src/reviewPosition";

describe("reviewPosition", () => {
  it("opens at the first change that needs review", () => {
    // Given a.ts is reviewed and b.ts has two hunks, the first already reviewed
    const blocks = [block(0, 0), block(1, 0), block(1, 1)];
    const reviewedBlocks = new Set([blocks[1]]);

    // When the review chooses where to open
    const stop = initialReviewStop({
      reviewed: [true, false],
      blocks,
      needsReview: (entry) => !reviewedBlocks.has(entry),
    });

    // Then it opens at b.ts's second hunk
    expect(stop).toEqual({ fileIndex: 1, block: blocks[2] });
  });

  it("stays in the file the URL names", () => {
    // Given unreviewed hunks in a.ts and b.ts
    const blocks = [block(0, 0), block(1, 0)];

    // When the URL names b.ts
    const stop = initialReviewStop({ reviewed: [false, false], blocks, routeFile: 1, needsReview });

    // Then the review resumes in b.ts
    expect(stop).toEqual({ fileIndex: 1, block: blocks[1] });
  });

  it("opens a file without text hunks when only it needs review", () => {
    // Given a.ts is reviewed, and an image with no text hunks still needs review
    const blocks = [block(0, 0)];

    // When the review chooses where to open
    const stop = initialReviewStop({ reviewed: [true, false], blocks, needsReview });

    // Then it opens the image without a hunk
    expect(stop).toEqual({ fileIndex: 1, block: undefined });
  });

  it("chooses nothing when every file is reviewed", () => {
    // Given every file is reviewed
    const blocks = [block(0, 0), block(1, 0)];

    // When the review chooses where to open
    const stop = initialReviewStop({ reviewed: [true, true], blocks, needsReview });

    // Then it leaves the cursor where it is
    expect(stop).toEqual(undefined);
  });
});

/** Every change needs review. */
function needsReview(): boolean {
  return true;
}

function block(fileIndex: number, hunkIndex: number): ChangeBlock {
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
