import { reviewIdFor } from "../../support/reviewIds";
import { updateHunkApprovals, hunkApprovals } from "../../../src/server/progress/logicalHunks";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { Storage } from "../../../src/server/database/storage";
import {
  identifyHunks,
  identifyMetadata,
  matchesHunk,
} from "../../../src/shared/diffs/hunkIdentity";
import { fileReviewed } from "../../../src/shared/progress/hunkProgress";
import { parsePatch } from "../../../src/client/viewer/patches";

describe("hunkApprovals", () => {
  let directory: string;
  let storage: Storage;
  const patch =
    "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n";

  beforeEach(async () => {
    directory = await mkdtemp("/tmp/opencode/biff-approvals-");
  });
  afterEach(async () => {
    await storage?.close();
    await rm(directory, { recursive: true, force: true });
  });

  test("hunk approvals preserve their timestamps across restart", async () => {
    // Given a persisted hunk approval
    const [hunk] = await identifyHunks(parsePatch(patch));
    storage = new Storage(`${directory}/state.sqlite`);
    await updateHunkApprovals(
      storage,
      reviewIdFor(storage, "review"),
      [{ identity: hunk, reviewed: true }],
      "head",
    );
    storage.db.exec("UPDATE logical_hunks SET reviewed_at='2026-01-01T00:00:00Z'");

    // When the daemon restarts
    await storage.close();
    storage = new Storage(`${directory}/state.sqlite`);

    // Then the original approval survives with its timestamp
    expect(
      storage.db
        .query(
          "SELECT path,reviewed_head,reviewed_at FROM logical_hunks WHERE reviewed_at IS NOT NULL",
        )
        .all(),
    ).toEqual([{ path: "file.ts", reviewed_head: "head", reviewed_at: "2026-01-01T00:00:00Z" }]);
  });

  test("marking a file stores only its units and clearing a hunk makes it incomplete", async () => {
    // Given a two-hunk file marked reviewed as a batch
    storage = new Storage(":memory:");
    const hunks = await identifyHunks(parsePatch(patch + "@@ -20 +20 @@\n-before\n+after\n"));
    await updateHunkApprovals(
      storage,
      reviewIdFor(storage, "review"),
      hunks.map((identity) => ({ identity, reviewed: true })),
      "head",
    );

    // When one hunk is cleared
    const records = await updateHunkApprovals(
      storage,
      reviewIdFor(storage, "review"),
      [{ identity: hunks[0], reviewed: false }],
      "head",
    );

    // Then the file is incomplete even though it was marked as a whole
    expect(
      fileReviewed("file.ts", hunks, (unit) => records.some((record) => matchesHunk(record, unit))),
    ).toBe(false);
  });

  test("a failed batch rolls back earlier changes in the same transaction", async () => {
    // Given an unreviewed two-hunk file
    storage = new Storage(":memory:");
    const hunks = await identifyHunks(parsePatch(patch + "@@ -20 +20 @@\n-before\n+after\n"));
    // And a database that rejects the second hunk
    storage.db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON logical_hunks
      WHEN NEW.hash='${hunks[1].hash}' BEGIN SELECT RAISE(ABORT, 'rejected'); END`);

    // When both hunks are marked reviewed in one batch
    await updateHunkApprovals(
      storage,
      reviewIdFor(storage, "review"),
      hunks.map((identity) => ({ identity, reviewed: true })),
      "head",
    ).catch(() => {});

    // Then no part of the batch was saved
    expect(await hunkApprovals(storage, reviewIdFor(storage, "review"))).toEqual([]);
  });

  test("non-text approval does not change when unrelated text changes", async () => {
    // Given an executable-bit change accompanying a text edit
    const modePatch = patch.replace(
      "--- a/file.ts",
      "old mode 100644\nnew mode 100755\n--- a/file.ts",
    );
    const [before] = await identifyMetadata(parsePatch(modePatch), "head");

    // When the text changes again but the executable-bit change stays the same
    const [after] = await identifyMetadata(
      parsePatch(modePatch.replace("+new", "+different")),
      "next",
    );

    // Then the non-text review unit retains its identity
    expect(matchesHunk(before, after)).toBe(true);
  });

  test("a binary change has a review unit even without text hunks", async () => {
    // Given a binary diff with immutable blob IDs
    const files = parsePatch(
      "diff --git a/picture.png b/picture.png\nindex 1234567..abcdef0 100644\nBinary files a/picture.png and b/picture.png differ\n",
    );

    // When its review units are identified
    const units = await identifyMetadata(files, "head");

    // Then binary content cannot be considered complete without an approval
    expect(fileReviewed("picture.png", units, () => false)).toBe(false);
  });

  test("clearing one duplicate leaves the other occurrence approved", async () => {
    // Given two approved occurrences of the same edit
    storage = new Storage(":memory:");
    const hunks = await identifyHunks(parsePatch(patch + "@@ -20 +20 @@\n-old\n+new\n"));
    await updateHunkApprovals(
      storage,
      reviewIdFor(storage, "review"),
      hunks.map((identity) => ({ identity, reviewed: true })),
      "head",
    );

    // When the first occurrence is unreviewed
    await updateHunkApprovals(
      storage,
      reviewIdFor(storage, "review"),
      [{ identity: hunks[0], reviewed: false }],
      "head",
    );

    // Then only the second occurrence retains approval
    expect(
      (await hunkApprovals(storage, reviewIdFor(storage, "review"))).map(
        (record) => record.oldLine,
      ),
    ).toEqual([20]);
  });

  test("clearing a hunk after file approval survives restart", async () => {
    // Given a file marked reviewed
    const [hunk] = await identifyHunks(parsePatch(patch));
    storage = new Storage(`${directory}/state.sqlite`);
    await updateHunkApprovals(
      storage,
      reviewIdFor(storage, "review"),
      [{ identity: hunk, reviewed: true }],
      "head",
    );

    // When the hunk is cleared and the database reopens
    await updateHunkApprovals(
      storage,
      reviewIdFor(storage, "review"),
      [{ identity: hunk, reviewed: false }],
      "head",
    );
    await storage.close();
    storage = new Storage(`${directory}/state.sqlite`);

    // Then restarting cannot resurrect the hunk approval
    expect(await hunkApprovals(storage, reviewIdFor(storage, "review"))).toEqual([]);
  });
});
