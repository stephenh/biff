import { reviewIdFor } from "../../support/reviewIds";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parsePatchFiles } from "@pierre/diffs";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import { captureHunkTexts } from "../../../src/shared/diffs/hunkText";
import { Storage } from "../../../src/server/database/storage";
import { insertReviewIfMissing } from "../../../src/server/stores/reviewStore";
import { hunkApprovals, recordLatestHunks } from "../../../src/server/progress/logicalHunks";
import { beginHunkGeneration } from "../../../src/server/progress/hunkGenerations";
import { mergeHunks } from "../../../src/server/reviews/reviewMerge";
import { querySeenHunks } from "../../../src/server/stores/logicalHunkStore";
import { queryHunkHistory } from "../../../src/server/stores/logicalHunkObservationStore";
import { seeHunk } from "../../../src/server/progress/hunkHistory";
import {
  settleReviewReconciliations,
  startReviewReconciliation,
} from "../../../src/server/reviews/reconciliationJobs";
import type { Comparison } from "../../../src/shared/progress/hunkHistory";
import { createCaller } from "../../../src/server/trpc/router";
import { testServices } from "../../support/testServices";
import { newReviewId } from "../../../src/server/reviews/reviews";

describe("seenHunks", () => {
  let storage: Storage;
  const scope = "example/repo/1";
  const comparison = { head: "a".repeat(40), base: "b".repeat(40) };
  const next = { ...comparison, head: "c".repeat(40) };
  beforeEach(() => {
    storage = new Storage(":memory:");
    insertReviewIfMissing(storage.db, scope, newReviewId());
  });
  afterEach(async () => {
    await settleReviewReconciliations(storage);
    await storage.close();
  });

  test("server observations alone do not retain disappeared hunks", async () => {
    // Given a comparison that nobody encountered
    await reconcile("first", comparison);
    // When a replacement comparison arrives
    await reconcile("second", next);
    // Then Historical excludes the unseen edit
    expect(queryHunkHistory(storage.db, reviewIdFor(storage, scope), "example.ts", next)).toEqual({
      observations: [],
      missing: 0,
    });
  });

  test("an encounter retains old code without a submitted review", async () => {
    // Given an encountered edit
    const [unit] = await reconcile("first", comparison);
    await seeHunk(storage, reviewIdFor(storage, scope), unit, comparison);
    // When different content replaces it
    await reconcile("second", next);
    // Then the old code is available without claiming an ancestor for the replacement
    expect(
      queryHunkHistory(storage.db, reviewIdFor(storage, scope), "example.ts", next).observations,
    ).toMatchObject([
      { head: comparison.head, base: comparison.base, diffText: "-before\n+first\n" },
    ]);
  });

  test("encounters do not approve hunks", async () => {
    // Given a current unreviewed edit
    const [unit] = await reconcile("first", comparison);
    // When it is encountered
    await seeHunk(storage, reviewIdFor(storage, scope), unit, comparison);
    // Then explicit review progress remains unchanged
    expect(await hunkApprovals(storage, reviewIdFor(storage, scope))).toEqual([]);
  });

  test("repeated encounters preserve their first timestamp", async () => {
    // Given an already encountered edit
    const [unit] = await reconcile("first", comparison);
    await seeHunk(storage, reviewIdFor(storage, scope), unit, comparison);
    storage.db.exec("UPDATE logical_hunks SET seen_at='2026-11-01T12:00:00Z'");
    // When the same save is retried
    const result = await seeHunk(storage, reviewIdFor(storage, scope), unit, comparison);
    // Then the idempotent receipt keeps the original encounter
    expect(result).toEqual({ seenAt: "2026-11-01T12:00:00Z" });
  });

  test("a delayed save retains the encountered comparison rather than today's edit", async () => {
    // Given a browser still displaying an older captured comparison
    const [unit] = await reconcile("first", comparison);
    // And a newer comparison has already arrived
    await reconcile("second", next);
    // When the old encounter reaches the server
    await seeHunk(storage, reviewIdFor(storage, scope), unit, comparison);
    // Then only the encountered content is marked seen
    expect(
      storage.db
        .query("SELECT diff_text,seen_at IS NOT NULL AS seen FROM logical_hunks ORDER BY rowid")
        .all(),
    ).toEqual([
      { diff_text: "-before\n+first\n", seen: 1 },
      { diff_text: "-before\n+second\n", seen: 0 },
    ]);
  });

  test("history presence is relative to the displayed comparison including its base", async () => {
    // Given a seen edit and a changed base under the same head
    const [unit] = await reconcile("first", comparison);
    await seeHunk(storage, reviewIdFor(storage, scope), unit, comparison);
    const rebased = { ...comparison, base: "d".repeat(40) };
    await reconcile("second", rebased);
    // When the old comparison is still displayed
    const history = queryHunkHistory(
      storage.db,
      reviewIdFor(storage, scope),
      "example.ts",
      comparison,
    );
    // Then its own seen content is not incorrectly shown as historical
    expect(history).toEqual({ observations: [], missing: 0 });
  });

  test("linked local presence does not hide a hunk absent from the PR comparison", async () => {
    // Given a locally encountered edit and a different PR comparison in the same review
    const [unit] = await reconcile("local", comparison, "local");
    await seeHunk(storage, reviewIdFor(storage, scope), unit, comparison);
    await reconcile("remote", next);
    // When the PR's seen-hunk summary is read
    const history = querySeenHunks(storage.db, reviewIdFor(storage, scope), next);
    // Then the retained local content is historical relative to that PR
    expect(history.hunks).toMatchObject([{ hash: unit.hash, present: false }]);
  });

  test("an encounter cannot invent a comparison", async () => {
    // Given an edit observed only in the first comparison
    const [unit] = await reconcile("first", comparison);
    // When a caller claims it was in an unknown comparison
    const result = seeHunk(storage, reviewIdFor(storage, scope), unit, next);
    // Then no unverified retention is admitted
    await expect(result).rejects.toThrow("This hunk is not in the captured comparison.");
  });

  test("a duplicate encounter retains only its occurrence", async () => {
    // Given two identical edits at different coordinates
    const [first] = await reconcile("first", comparison, "pr", scope, true);
    // When only the first occurrence is encountered
    await seeHunk(storage, reviewIdFor(storage, scope), first, comparison);
    // Then duplicate disambiguation keeps the second occurrence unseen
    expect(
      storage.db
        .query("SELECT old_line,seen_at IS NOT NULL AS seen FROM logical_hunks ORDER BY old_line")
        .all(),
    ).toEqual([
      { old_line: 1, seen: 1 },
      { old_line: 20, seen: 0 },
    ]);
  });

  test("linking reviews preserves seen evidence", async () => {
    // Given a seen local identity and an unseen matching PR identity
    const local = insertReviewIfMissing(storage.db, "local", newReviewId());
    const [unit] = await reconcile("first", comparison, "local", "local");
    await seeHunk(storage, local.id, unit, comparison);
    await reconcile("first", comparison);
    // When the local review merges into the PR review
    mergeHunks(storage.db, local.id, insertReviewIfMissing(storage.db, scope, newReviewId()).id);
    // Then the canonical hunk keeps its encounter evidence
    expect(querySeenHunks(storage.db, reviewIdFor(storage, scope), comparison).hunks).toMatchObject(
      [{ hash: unit.hash, present: true }],
    );
  });

  test("an early focus request waits for complete comparison evidence without blocking reads", async () => {
    // Given a ready file whose PR-wide inventory is still being finalized
    const files = parsePatchFiles(patch("first")).flatMap((entry) => entry.files);
    const [unit] = await identifyHunks(files);
    const held = Promise.withResolvers<void>();
    startReviewReconciliation(storage, scope, comparison, ["example.ts"], async (reporter) => {
      reporter.sharedReady();
      reporter.ready("example.ts");
      await held.promise;
      await reconcile("first", comparison);
    });
    const caller = createCaller(testServices(storage));
    const pending = caller.review.seeHunk({
      review: { repo: "example/repo", number: 1 },
      identity: unit,
      ...comparison,
    });
    await hunkApprovals(storage, reviewIdFor(storage, scope));
    // When finalization commits the server-observed comparison
    held.resolve();
    await pending;
    // Then the original encounter is retained rather than failing the early request
    expect(querySeenHunks(storage.db, reviewIdFor(storage, scope), comparison).hunks).toMatchObject(
      [{ hash: unit.hash, present: true }],
    );
  });

  test("duplicate addition-only hunks retain the focused occurrence by its added-line coordinate", async () => {
    // Given two identical addition-only hunks that include unchanged context
    const [first] = await reconcilePatch(additionOrDeletionPatch("addition", [1, 20]), comparison);
    // When the first addition-only hunk is encountered
    await seeHunk(storage, reviewIdFor(storage, scope), first, comparison);
    // Then only its logical identity is seen, despite the old side having no changed lines
    expect(
      storage.db
        .query("SELECT new_line,seen_at IS NOT NULL AS seen FROM logical_hunks ORDER BY new_line")
        .all(),
    ).toEqual([
      { new_line: 2, seen: 1 },
      { new_line: 21, seen: 0 },
    ]);
  });

  test("duplicate deletion-only hunks retain the focused occurrence by its deleted-line coordinate", async () => {
    // Given two identical deletion-only hunks that include unchanged context
    const [first] = await reconcilePatch(additionOrDeletionPatch("deletion", [1, 20]), comparison);
    // When the first deletion-only hunk is encountered
    await seeHunk(storage, reviewIdFor(storage, scope), first, comparison);
    // Then only its logical identity is seen, despite the new side having no changed lines
    expect(
      storage.db
        .query("SELECT old_line,seen_at IS NOT NULL AS seen FROM logical_hunks ORDER BY old_line")
        .all(),
    ).toEqual([
      { old_line: 2, seen: 1 },
      { old_line: 21, seen: 0 },
    ]);
  });

  test("a moved unique addition-only hunk can be saved after a later comparison duplicates its identity", async () => {
    // Given a unique addition-only hunk whose logical identity survives a line shift
    await reconcilePatch(additionOrDeletionPatch("addition", [1]), comparison);
    const [moved] = await reconcilePatch(additionOrDeletionPatch("addition", [20]), next);
    // And a newer comparison makes the original identity position-dependent
    await reconcilePatch(additionOrDeletionPatch("addition", [1, 40]), {
      ...comparison,
      head: "d".repeat(40),
    });
    // When the delayed encounter of the moved version reaches the server
    await seeHunk(storage, reviewIdFor(storage, scope), moved, next);
    // Then its captured position resolves back to the original logical identity
    expect(
      storage.db
        .query("SELECT new_line,seen_at IS NOT NULL AS seen FROM logical_hunks ORDER BY new_line")
        .all(),
    ).toEqual([
      { new_line: 2, seen: 1 },
      { new_line: 41, seen: 0 },
    ]);
  });

  test("an addition-only hunk cannot invent an added-line coordinate within a captured comparison", async () => {
    // Given duplicate addition-only hunks with known added-line coordinates
    const [first] = await reconcilePatch(additionOrDeletionPatch("addition", [1, 20]), comparison);
    // When an encounter claims a different changed line with the same text
    const result = seeHunk(
      storage,
      reviewIdFor(storage, scope),
      { ...first, newLine: first.newLine + 1 },
      comparison,
    );
    // Then captured-comparison validation still rejects the invented occurrence
    await expect(result).rejects.toThrow("This hunk is not in the captured comparison.");
  });

  /** Keep classification real while controlling source/comparison ordering independently. */
  async function reconcile(
    content: string,
    version: Comparison,
    source: "pr" | "local" = "pr",
    reviewScope = scope,
    duplicate = false,
  ) {
    return reconcilePatch(
      patch(content) + (duplicate ? "@@ -20 +20 @@\n-before\n+first\n" : ""),
      version,
      source,
      reviewScope,
    );
  }

  /** Run production identity and text capture together so header offsets remain realistic. */
  async function reconcilePatch(
    patch: string,
    version: Comparison,
    source: "pr" | "local" = "pr",
    reviewScope = scope,
  ) {
    const files = parsePatchFiles(patch).flatMap((entry) => entry.files);
    const hunks = await identifyHunks(files);
    const texts = captureHunkTexts(files, hunks);
    await recordLatestHunks(
      storage,
      reviewIdFor(storage, reviewScope),
      hunks.map((hunk) => ({ ...hunk, text: texts.get(hunk) })),
      version.head,
      source,
      beginHunkGeneration(storage, reviewIdFor(storage, reviewScope), source),
      version.base,
    );
    return hunks;
  }
});

/** A real patch avoids fake hunk identities in retention tests. */
function patch(content: string): string {
  return `diff --git a/example.ts b/example.ts\n--- a/example.ts\n+++ b/example.ts\n@@ -1 +1 @@\n-before\n+${content}\n`;
}

/** Addition-only and deletion-only hunks use insertion-point coordinates on the side with no changed lines. */
function additionOrDeletionPatch(change: "addition" | "deletion", starts: number[]): string {
  return (
    "diff --git a/example.ts b/example.ts\n--- a/example.ts\n+++ b/example.ts\n" +
    starts
      .map((line) =>
        change === "addition"
          ? `@@ -${line},2 +${line},3 @@\n before\n+repeated\n after\n`
          : `@@ -${line},3 +${line},2 @@\n before\n-repeated\n after\n`,
      )
      .join("")
  );
}
