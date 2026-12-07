import { prStack } from "../../../src/server/pullRequests/prStack";
import { reviewIdFor } from "../../support/reviewIds";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeGitHub } from "../../fakes/FakeGitHub";
import { recordLatestHunks, updateHunkApprovals } from "../../../src/server/progress/logicalHunks";
import { beginHunkGeneration } from "../../../src/server/progress/hunkGenerations";
import { findOrCreateReview } from "../../../src/server/reviews/reviews";
import { Storage } from "../../../src/server/database/storage";
import type { HunkIdentity } from "../../../src/shared/diffs/hunkIdentity";

describe("prStackProgress", () => {
  let storage: Storage;
  let github: FakeGitHub;
  const scope = "example/project/10";
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const hunk: HunkIdentity = {
    path: "file.ts",
    hash: "edit",
    oldLine: 1,
    newLine: 1,
    duplicate: false,
  };

  beforeEach(() => {
    storage = new Storage(":memory:");
    github = new FakeGitHub();
    github.open("Example/Project/10", {
      title: "Base",
      head,
      base,
      baseRef: "main",
      headRef: "first",
    });
    github.open("Example/Project/20", {
      title: "Top",
      head: "c".repeat(40),
      base: head,
      baseRef: "first",
      headRef: "second",
    });
    // Stack progress comes from saved hunks; reading a diff would make it needlessly expensive.
    github.pullRequestDiff = async () => {
      throw new Error("Stack progress must not read a diff");
    };
  });
  afterEach(async () => {
    await storage.close();
  });

  test("counts current reviewable units without fetching any diffs", async () => {
    // Given one approved hunk, an untouched hunk, and an auto-reviewed unit
    await findOrCreateReview(storage, scope);
    await recordLatestHunks(
      storage,
      reviewIdFor(storage, scope),
      [hunk, { ...hunk, hash: "untouched" }, { ...hunk, hash: "generated", reviewable: false }],
      head,
      "pr",
      beginHunkGeneration(storage, reviewIdFor(storage, scope), "pr"),
      base,
    );
    // And an old approval that is no longer present in the PR
    await updateHunkApprovals(
      storage,
      reviewIdFor(storage, scope),
      [{ identity: { ...hunk, hash: "removed" }, reviewed: true }],
      "old-head",
    );
    await updateHunkApprovals(
      storage,
      reviewIdFor(storage, scope),
      [{ identity: hunk, reviewed: true }],
      head,
    );

    // When the stack is loaded with a differently cased repository name
    const result = await prStack(storage.db, github, "Example/Project", 10);

    // Then only current reviewable units contribute to the cached progress
    expect(result?.pulls[0].progress).toEqual({ reviewed: 1, total: 2 });
  });

  test("omits progress when the PR has never been compared", async () => {
    // Given no stored comparison for either PR
    // When their stack is loaded
    const result = await prStack(storage.db, github, "Example/Project", 10);

    // Then unknown totals are not presented as zero
    expect(result?.pulls).toEqual([
      { number: 10, title: "Base" },
      { number: 20, title: "Top" },
    ]);
  });

  test("omits a stale head's counts", async () => {
    // Given a comparison from before the latest push
    await findOrCreateReview(storage, scope);
    await recordLatestHunks(
      storage,
      reviewIdFor(storage, scope),
      [hunk],
      "old-head",
      "pr",
      beginHunkGeneration(storage, reviewIdFor(storage, scope), "pr"),
      base,
    );

    // When the current stack is loaded
    const result = await prStack(storage.db, github, "Example/Project", 10);

    // Then the old total is not shown for the new head
    expect(result?.pulls[0].progress).toBeUndefined();
  });

  test("omits counts after the comparison base changes", async () => {
    // Given the same head was compared against an older base
    await findOrCreateReview(storage, scope);
    await recordLatestHunks(
      storage,
      reviewIdFor(storage, scope),
      [hunk],
      head,
      "pr",
      beginHunkGeneration(storage, reviewIdFor(storage, scope), "pr"),
      "old-base",
    );

    // When its stack is loaded
    const result = await prStack(storage.db, github, "Example/Project", 10);

    // Then the old comparison is not treated as current
    expect(result?.pulls[0].progress).toBeUndefined();
  });

  test("keeps known empty comparisons distinct from unknown totals", async () => {
    // Given a complete comparison with no reviewable units
    await findOrCreateReview(storage, scope);
    await recordLatestHunks(
      storage,
      reviewIdFor(storage, scope),
      [],
      head,
      "pr",
      beginHunkGeneration(storage, reviewIdFor(storage, scope), "pr"),
      base,
    );

    // When its stack is loaded
    const result = await prStack(storage.db, github, "Example/Project", 10);

    // Then its known zero total is retained
    expect(result?.pulls[0].progress).toEqual({ reviewed: 0, total: 0 });
  });
});
