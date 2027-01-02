import { reviewIdFor } from "../../support/reviewIds";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Storage } from "../../../src/server/database/storage";
import { storeSummary } from "../../../src/server/prs/prs";
import { saveReviewReceipt } from "../../../src/server/prs/prReviews";
import { beginHunkGeneration } from "../../../src/server/reviews/hunkGenerations";
import { mergeHunks } from "../../../src/server/reviews/reviewMerge";
import { recordPrHunks } from "../../../src/server/reviews/reconciliation";
import { queryReviewByAlias } from "../../../src/server/stores/reviewStore";
import { recordPullRequest } from "../../../src/server/reviews/reviews";
import { seeHunk } from "../../../src/server/reviews/logicalHunkObservations";
import { queryHunkHistory } from "../../../src/server/stores/logicalHunkObservationStore";
import { captureSinceReview, recordSinceReview } from "../../../src/server/reviews/sinceReview";
import { insertUserStateIfMissing } from "../../../src/server/stores/prUserStateStore";
import { FakeGitHub } from "../../fakes/FakeGitHub";
import type { PullRequestDiff } from "../../../src/shared/prs/prs";
import { parsePatchFiles } from "@pierre/diffs";
import { captureHunkTexts, renderHunkTexts } from "../../../src/shared/diffs/hunkText";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import { createCaller } from "../../../src/server/trpc/router";
import { testServices } from "../../support/testServices";
import { gitHubPatch } from "../../../src/server/github/githubClient";

describe("logicalHunkObservations", () => {
  let storage: Storage;
  const scope = "example/repo/1";
  const head = "a".repeat(40);
  const base = "c".repeat(40);
  beforeEach(async () => {
    storage = new Storage(":memory:");
    storeSummary(storage.db, {
      number: 1,
      title: "History",
      url: "https://github.com/example/repo/pull/1",
      repository: { nameWithOwner: "example/repo" },
      author: { login: "author" },
      isDraft: false,
      updatedAt: "2026-11-04",
    });
    insertUserStateIfMissing(storage.db, scope);
    await reconcile(head, "first");
  });
  afterEach(async () => {
    await storage.close();
  });

  /** Feed complete real patches through production classification and persistence. */
  async function reconcile(
    sha: string,
    content: string,
    line = 1,
    comparisonBase = base,
    reviewScope = scope,
    changedFiles = 1,
  ) {
    const review: PullRequestDiff = {
      pr: {
        number: 1,
        title: "History",
        body: "",
        html_url: "https://github.com/example/repo/pull/1",
        state: "open",
        draft: false,
        user: { login: "author" },
        head: { sha, ref: "feature" },
        base: { sha: comparisonBase, ref: "main" },
        changed_files: changedFiles,
      },
      commit: "all",
      commits: [],
      patch: patch(content, line),
    };
    await recordPullRequest(storage, reviewScope, [sha], false, sha);
    const github = {
      pullRequest: async () => review.pr,
      comparison: async () => ({ before: "c".repeat(40), blobs: {} }),
      contents: async () => ({
        oldFile: { name: "example.ts", contents: "before\n" },
        newFile: { name: "example.ts", contents: content + "\n" },
      }),
    };
    return recordPrHunks(
      storage,
      github,
      reviewScope,
      "me",
      { ...review, ...gitHubPatch(review.patch) },
      beginHunkGeneration(storage, reviewIdFor(storage, reviewScope), "pr"),
    );
  }

  /** Keep the submitted comparison available to the legacy backfill path. */
  function submit() {
    const captured = captureSinceReview(storage.db, reviewIdFor(storage, scope), head, base)!;
    saveReviewReceipt(storage.db, scope, {
      id: 1,
      user: { login: "me" },
      state: "APPROVED",
      body: "",
      commit_id: head,
      submitted_at: "2026-11-01T12:00:00Z",
      html_url: "https://github.com/example/repo/pull/1",
    });
    recordSinceReview(storage.db, reviewIdFor(storage, scope), "me", 1, head, base, captured.units);
  }

  test("reconciliation stores the hunk body without positional headers", () => {
    // Given a classified current comparison
    // When retained text is read
    const rows = storage.db.query("SELECT diff_text FROM logical_hunks").all();
    // Then source text can be reused at any observed position
    expect(rows).toEqual([{ diff_text: "-before\n+first\n" }]);
  });

  test("moving unchanged content retains both observed positions", async () => {
    // Given the same logical edit observed at two positions
    const [unit] = await identifyHunks(
      parsePatchFiles(patch("first")).flatMap((entry) => entry.files),
    );
    await seeHunk(storage, reviewIdFor(storage, scope), unit, { head, base });
    await reconcile("b".repeat(40), "first", 50);
    // When a later edit makes that hunk historical
    await reconcile("d".repeat(40), "replacement", 50);
    // Then the earlier coordinates survive current-state reconciliation
    expect(
      queryHunkHistory(storage.db, reviewIdFor(storage, scope), "example.ts").observations,
    ).toMatchObject([
      { head, oldLine: 1, newLine: 1, diffText: "-before\n+first\n" },
      { head: "b".repeat(40), oldLine: 50, newLine: 50, diffText: "-before\n+first\n" },
    ]);
  });

  test("unchanged refreshes do not duplicate observations", async () => {
    // Given an already recorded comparison
    // When it is reconciled again
    await reconcile(head, "first");
    // Then the observation is retained once
    expect(
      storage.db.query("SELECT count(*) AS count FROM logical_hunk_observations").get(),
    ).toEqual({ count: 1 });
  });

  test("same-head base updates retain distinct observations", async () => {
    // Given a recorded head/base comparison
    // When the base changes without changing this edit
    await reconcile(head, "first", 1, "d".repeat(40));
    // Then the two observed comparisons remain distinguishable
    expect(
      storage.db
        .query("SELECT comparison_base_sha FROM logical_hunk_observations ORDER BY id")
        .all(),
    ).toEqual([{ comparison_base_sha: base }, { comparison_base_sha: "d".repeat(40) }]);
  });

  test("incomplete comparisons do not record historical observations", async () => {
    // Given a complete captured comparison
    // When a newer patch omits a reported file
    await reconcile("b".repeat(40), "truncated", 1, base, scope, 2);
    // Then only the complete comparison contributes history
    expect(
      storage.db.query("SELECT comparison_head_sha FROM logical_hunk_observations").all(),
    ).toEqual([{ comparison_head_sha: head }]);
  });

  test("legacy current hunks are filled during an unchanged comparison refresh", async () => {
    // Given a pre-migration current hunk without retained text
    storage.db.exec(
      "UPDATE logical_hunks SET diff_text=NULL; DELETE FROM logical_hunk_observations;",
    );
    // When its already-current comparison is loaded normally
    await reconcile(head, "first");
    // Then the legacy body is captured without requiring a push
    expect(storage.db.query("SELECT diff_text FROM logical_hunks").all()).toEqual([
      { diff_text: "-before\n+first\n" },
    ]);
  });

  test("linked review merges preserve observation foreign keys", async () => {
    // Given two reviews sharing one edit but observing different heads
    const other = "example/repo/2";
    await reconcile("b".repeat(40), "first", 1, base, other);
    // When the reviews merge
    mergeHunks(
      storage.db,
      queryReviewByAlias(storage.db, other)!.id,
      queryReviewByAlias(storage.db, scope)!.id,
    );
    // Then neither observation is lost with the retired hunk row
    expect(
      storage.db
        .query("SELECT comparison_head_sha FROM logical_hunk_observations ORDER BY id")
        .all(),
    ).toEqual([{ comparison_head_sha: head }, { comparison_head_sha: "b".repeat(40) }]);
  });

  test("the history pane reads retained hunks without asking GitHub", async () => {
    // Given a retained submitted hunk followed by replacement code
    submit();
    await reconcile("b".repeat(40), "replacement");
    // And a GitHub that answers nothing
    const caller = createCaller(testServices(storage, new FakeGitHub(), "me"));
    // When the file's historical pane loads
    const result = await caller.review.historicalHunks({
      review: { repo: "example/repo", number: 1 },
      path: "example.ts",
    });
    // Then it receives the retained hunk
    expect(result.observations).toMatchObject([
      { path: "example.ts", diffText: "-before\n+first\n" },
    ]);
  });

  test("retained bodies round-trip without inventing a final newline", () => {
    // Given an edit whose new side has no final newline
    const text = {
      diffText: "-before\n+after\n\\ No newline at end of file\n",
      oldLine: 10,
      newLine: 10,
    };
    // When its standalone reference patch is parsed
    const file = parsePatchFiles(renderHunkTexts("example.ts", [text]), undefined, true)[0]
      .files[0];
    // Then the renderer receives the exact new-side content
    expect(file.additionLines).toEqual(["after"]);
  });

  test("retained pure insertions preserve their insertion-point coordinates", async () => {
    // Given a zero-context insertion after old line 5
    const files = parsePatchFiles(
      "diff --git a/example.ts b/example.ts\n--- a/example.ts\n+++ b/example.ts\n@@ -5,0 +6,1 @@\n+inserted\n",
      undefined,
      true,
    )[0].files;
    const hunks = await identifyHunks(files);
    const captured = captureHunkTexts(files, hunks).get(hunks[0])!;
    // When the retained hunk is reconstructed
    const rendered = parsePatchFiles(renderHunkTexts("example.ts", [captured]), undefined, true)[0]
      .files[0];
    // Then its original empty old-side range is preserved
    expect(rendered.hunks[0]).toMatchObject({
      deletionStart: 5,
      deletionCount: 0,
      additionStart: 6,
      additionCount: 1,
    });
  });

  test("a seen hunk without saved text counts as missing beside the retained versions", async () => {
    // Given two old versions, only one of which has retained text
    submit();
    await reconcile("b".repeat(40), "second");
    // And the intermediate hunk was encountered before it disappeared
    const [unit] = await identifyHunks(
      parsePatchFiles(patch("second")).flatMap((entry) => entry.files),
    );
    await seeHunk(storage, reviewIdFor(storage, scope), unit, { head: "b".repeat(40), base });
    await reconcile("d".repeat(40), "current");
    storage.db
      .query("UPDATE logical_hunks SET diff_text=NULL WHERE diff_text=?")
      .run("-before\n+first\n");
    const caller = createCaller(testServices(storage, new FakeGitHub(), "me"));
    // When the historical pane loads
    const history = await caller.review.historicalHunks({
      review: { repo: "example/repo", number: 1 },
      path: "example.ts",
    });
    // Then the retained version is shown, and the hunk without text is counted as missing
    expect(history).toMatchObject({
      observations: [{ diffText: "-before\n+second\n" }],
      missing: 1,
    });
  });
});

/** A single logical replacement makes identity reuse and position changes explicit. */
function patch(content: string, line = 1): string {
  return `diff --git a/example.ts b/example.ts\n--- a/example.ts\n+++ b/example.ts\n@@ -${line} +${line} @@\n-before\n+${content}\n`;
}
