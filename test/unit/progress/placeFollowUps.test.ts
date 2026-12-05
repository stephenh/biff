import { describe, expect, it } from "bun:test";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import type { FollowUp } from "../../../src/shared/progress/followUps";
import { parseInput } from "../../../src/client/viewer/patches";
import { placeFollowUps } from "../../../src/client/progress/FollowUpList";

const patch = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1 +1 @@",
  "-before();",
  "+after();",
  "diff --git a/b.ts b/b.ts",
  "--- a/b.ts",
  "+++ b/b.ts",
  "@@ -1 +1 @@",
  "-old();",
  "+renewed();",
  "",
].join("\n");

describe("placeFollowUps", () => {
  it("orders follow-ups by file, then line", async () => {
    // Given a thread on line 9 of b.ts and a thread on line 5 of a.ts
    const files = parseInput(patch);
    const hunks = await identifyHunks(files);
    const items = [thread("t1", "b.ts", 9), thread("t2", "a.ts", 5)];
    // And a flagged hunk on line 1 of b.ts
    items.push({ type: "hunk", head: "head", source: "pr", ...hunks[1] });

    // When they are placed in the diff
    const targets = placeFollowUps(items, hunks, files);

    // Then a.ts comes first, and b.ts's hunk comes before its later thread
    expect(targets.map((target) => [target.fileIndex, target.line])).toEqual([
      [0, 5],
      [1, 1],
      [1, 9],
    ]);
  });

  it("leaves out a flagged hunk that is no longer in the diff", async () => {
    // Given a flagged hunk whose text changed since it was flagged
    const files = parseInput(patch);
    const hunks = await identifyHunks(files);
    const items: FollowUp[] = [
      { type: "hunk", head: "old", source: "pr", ...hunks[0], hash: "gone" },
    ];

    // When it is placed in the diff
    const targets = placeFollowUps(items, hunks, files);

    // Then there is nothing to visit
    expect(targets).toEqual([]);
  });

  it("puts a thread on a file outside the diff after every file", async () => {
    // Given a thread on a file this diff does not change, and one on b.ts
    const files = parseInput(patch);
    const hunks = await identifyHunks(files);
    const items = [thread("t1", "removed.ts", 1), thread("t2", "b.ts", 3)];

    // When they are placed in the diff
    const targets = placeFollowUps(items, hunks, files);

    // Then the outside thread comes last, past the final file index
    expect(targets.map((target) => target.fileIndex)).toEqual([1, 2]);
  });
});

function thread(id: string, path: string, line: number): FollowUp {
  return { type: "thread", id, label: "Thread", location: { path, line, side: "RIGHT" } };
}
