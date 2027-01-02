import { describe, expect, test } from "bun:test";
import {
  reviewReconciliation,
  settleReviewReconciliations,
  startReviewReconciliation,
  waitForReviewState,
} from "../../../src/server/reviews/reconciliationJobs";
import { prAlias } from "../../../src/shared/reviews/reviewAliases";
import { testContext } from "../../support/testServices";

describe("reconciliationJobs", () => {
  const pr = { repo: "example/repo", number: 1 };
  const scope = prAlias(pr.repo, pr.number);
  const head = "a".repeat(40);
  const base = "b".repeat(40);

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
