import { describe, expect, test } from "bun:test";
import { createTwoFilesPatch } from "diff";
import {
  reviewReconciliation,
  settleReviewReconciliations,
  startReviewReconciliation,
  waitForReviewState,
} from "../../../src/server/reviews/reconciliationJobs";
import { hunkApprovals } from "../../../src/server/progress/logicalHunks";
import { identifyPatchHunks, matchesHunk } from "../../../src/shared/diffs/hunkIdentity";
import { prAlias } from "../../../src/shared/reviews/reviewAliases";
import { reviewIdFor } from "../../support/reviewIds";
import { testContext } from "../../support/testServices";

describe("reconciliationJobs", () => {
  const pr = { repo: "example/repo", number: 1 };
  const scope = prAlias(pr.repo, pr.number);
  const head = "a".repeat(40);
  const base = "b".repeat(40);

  test("readers can approve a ready file's hunks while another file loads", async () => {
    // Given two files whose import changes require source text to classify
    const { caller, github, storage } = testContext();
    const before = 'import { old } from "pkg";\nconst value = 1;\n';
    const after = 'import { next } from "pkg";\nconst value = 2;\n';
    const paths = ["first.ts", "second.ts"];
    github.open(scope, {
      head,
      base,
      changedFiles: paths.length,
      patch: paths.map((path) => createTwoFilesPatch(path, path, before, after)).join(""),
      files: {
        [base]: { "first.ts": before, "second.ts": before },
        [head]: { "first.ts": after, "second.ts": after },
      },
    });
    // And GitHub delays the second file
    const slow = github.hold("contents", "second.ts");
    try {
      // When the reader opens the PR and Biff finishes the first file
      const loaded = await caller.pr.openDiff({ pr });
      expect(loaded.reconciliation).toEqual(true);
      await until(() => reviewReconciliation(storage, scope)?.files["first.ts"] === "ready");
      const status = await caller.review.reconciliation({ review: pr });
      // Then the reader can approve a hunk before the second file arrives and keep that approval
      expect(status).toEqual({
        head,
        base,
        state: "running",
        files: { "first.ts": "ready", "second.ts": "running" },
      });
      const { hunks } = await identifyPatchHunks(loaded.patch);
      // The last hunk includes the value change, so Biff can't skip it as an import-only edit.
      const hunk = hunks.filter((entry) => entry.path === "first.ts").at(-1);
      if (!hunk) throw new Error("Expected a hunk in first.ts");
      const reviewId = reviewIdFor(storage, scope);
      const saving = caller.review.saveApprovals({
        review: pr,
        head,
        changes: [{ identity: hunk, reviewed: true }],
      });
      // Biff saves the approval immediately, but pushing Viewed can wait for the whole comparison.
      await until(async () => (await hunkApprovals(storage, reviewId)).length > 0);
      expect(await hunkApprovals(storage, reviewId)).toMatchObject([
        { path: "first.ts", hash: hunk.hash },
      ]);
      slow.release();
      await saving;
      await settleReviewReconciliations(storage);
      const approvals = await hunkApprovals(storage, reviewId);
      expect(approvals.some((entry) => matchesHunk(entry, hunk))).toEqual(true);
      expect(reviewReconciliation(storage, scope)?.state).toEqual("ready");
    } finally {
      slow.release();
    }
  });

  test("readers can retry a failed GitHub lookup without reopening the PR", async () => {
    // Given GitHub fails to return the PR before Biff can prepare any files
    const { storage, github, caller } = testContext();
    github.open(scope, { head, base });
    const failure = github.fail("pullRequest", "GitHub unavailable");
    startReviewReconciliation(storage, scope, { head, base }, ["file.ts"], async (reporter) => {
      await github.pullRequest(pr.repo, pr.number);
      reporter.sharedReady();
      reporter.ready("file.ts");
    });
    await settleReviewReconciliations(storage);
    await expect(waitForReviewState(storage, scope)).rejects.toThrow("GitHub unavailable");
    // When the user retries after GitHub recovers
    failure.stop();
    await caller.review.retryReconciliation({ review: pr });
    await waitForReviewState(storage, scope);
    await settleReviewReconciliations(storage);

    // Then the same comparison becomes ready without reopening the review
    expect(reviewReconciliation(storage, scope)).toEqual({
      head,
      base,
      state: "ready",
      error: undefined,
      files: { "file.ts": "ready" },
    });
  });

  test("finishing an older comparison leaves the new head's file status intact", async () => {
    // Given an old comparison waiting on source
    const { storage } = testContext();
    const release = Promise.withResolvers<void>();
    startReviewReconciliation(storage, scope, { head, base }, ["old.ts"], async (reporter) => {
      await release.promise;
      reporter.ready("old.ts");
    });

    // When a new head replaces it before its request finishes
    const next = "c".repeat(40);
    startReviewReconciliation(
      storage,
      scope,
      { head: next, base },
      ["new.ts"],
      async (reporter) => {
        reporter.ready("new.ts");
      },
    );
    release.resolve();
    await settleReviewReconciliations(storage);

    // Then only the new comparison's file inventory is visible
    expect(reviewReconciliation(storage, scope)).toEqual({
      head: next,
      base,
      state: "ready",
      files: { "new.ts": "ready" },
    });
  });
});

/** Bound readiness waits so a broken worker fails the test rather than hanging cleanup. */
async function until(ready: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await ready()) return;
    await Bun.sleep(5);
  }
  throw new Error("Reconciliation did not reach the expected state");
}
