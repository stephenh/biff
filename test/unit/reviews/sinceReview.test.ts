import { updateHunkApprovals } from "../../../src/server/reviews/logicalHunks";
import { reviewIdFor } from "../../support/reviewIds";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Storage } from "../../../src/server/database/storage";
import { storeSummary } from "../../../src/server/prs/prs";
import { saveReviewReceipt } from "../../../src/server/prs/prReviews";
import { beginHunkGeneration } from "../../../src/server/reviews/hunkGenerations";
import { recordPullRequest } from "../../../src/server/reviews/reviews";
import { recordPrHunks } from "../../../src/server/reviews/reconciliation";
import {
  captureSinceReview,
  readSinceReview,
  recordSinceReview,
} from "../../../src/server/reviews/sinceReview";
import { insertUserStateIfMissing } from "../../../src/server/stores/prUserStateStore";
import { querySinceReviewHunks } from "../../../src/server/stores/logicalHunkStore";
import { createApi } from "../../../src/server/daemon/api";
import { FakeGitHub } from "../../fakes/FakeGitHub";
import type { PullRequestDiff } from "../../../src/shared/prs/prs";
import { apiClient } from "../../support/apiClient";
import { testServices } from "../../support/testServices";
import { gitHubPatch } from "../../../src/server/github/githubClient";

describe("sinceReview", () => {
  let storage: Storage;
  let current: PullRequestDiff;
  const scope = "example/repo/1";
  const firstHead = "a".repeat(40);
  const secondHead = "b".repeat(40);
  const base = "c".repeat(40);

  beforeEach(async () => {
    storage = new Storage(":memory:");
    storeSummary(storage.db, {
      number: 1,
      title: "Review",
      url: "https://github.com/example/repo/pull/1",
      repository: { nameWithOwner: "example/repo" },
      author: { login: "author" },
      isDraft: false,
      updatedAt: "2026-11-04",
    });
    insertUserStateIfMissing(storage.db, scope);
    await reconcile(firstHead, "first");
  });
  afterEach(async () => {
    await storage.close();
  });

  /** GitHub with this test's PR at its first head, where "me" reviews. */
  function reviewer(): FakeGitHub {
    const github = new FakeGitHub();
    github.login = "me";
    github.open(scope, { head: firstHead, base });
    return github;
  }

  /** Reconcile real patches, including identities nobody has checked. */
  async function reconcile(head: string, contents: string, comparisonBase = base) {
    current = {
      pr: {
        number: 1,
        title: "Review",
        body: "",
        html_url: "https://github.com/example/repo/pull/1",
        state: "open",
        draft: false,
        user: { login: "author" },
        head: { sha: head, ref: "feature" },
        base: { sha: comparisonBase, ref: "main" },
        changed_files: 1,
      },
      commit: "all",
      commits: [],
      patch: `diff --git a/example.ts b/example.ts\n--- a/example.ts\n+++ b/example.ts\n@@ -1 +1 @@\n-before\n+${contents}\n`,
    };
    await recordPullRequest(storage, scope, [head], false, head);
    const github = {
      pullRequest: async () => current.pr,
      comparison: async () => ({ before: "c".repeat(40), blobs: {} }),
      contents: async () => ({
        oldFile: { name: "example.ts", contents: "before" },
        newFile: { name: "example.ts", contents },
      }),
    };
    await recordPrHunks(
      storage,
      github,
      scope,
      "me",
      { ...current, ...gitHubPatch(current.patch) },
      beginHunkGeneration(storage, reviewIdFor(storage, scope), "pr"),
    );
  }

  /** Publish a real receipt and advance membership using its admitted inventory. */
  function submit() {
    const captured = captureSinceReview(
      storage.db,
      reviewIdFor(storage, scope),
      current.pr.head.sha,
      base,
    )!;
    observe(1, "me");
    recordSinceReview(
      storage.db,
      reviewIdFor(storage, scope),
      "me",
      1,
      current.pr.head.sha,
      captured.base,
      captured.units,
    );
  }

  /** Imported reviews deliberately have no invented historical base. */
  function observe(id: number, login: string, state = "APPROVED", body = "Reviewed") {
    saveReviewReceipt(storage.db, scope, {
      id,
      user: { login },
      state,
      body,
      commit_id: current.pr.head.sha,
      submitted_at: `2026-11-04T12:00:0${id}Z`,
      html_url: current.pr.html_url,
    });
  }

  test("unchecked hunks are existing after a successful submission", () => {
    // Given a complete comparison with no checkbox approvals
    // When the review is submitted
    submit();
    // Then the complete inventory belongs to that review
    expect(readSinceReview(storage.db, reviewIdFor(storage, scope), "me").hunks).toMatchObject([
      { sinceReview: "existing", present: true },
    ]);
  });

  test("replacement keeps the old hunk discoverable and accents the new one", async () => {
    // Given a submitted review
    submit();
    // When a push replaces its only hunk
    await reconcile(secondHead, "replacement");
    // Then identities express membership without claiming ancestry
    expect(readSinceReview(storage.db, reviewIdFor(storage, scope), "me").hunks).toMatchObject([
      { sinceReview: "existing", present: false },
      { sinceReview: "new", present: true },
    ]);
  });

  test("checkbox approvals do not clear historical classification", async () => {
    // Given a new hunk after submission
    submit();
    await reconcile(secondHead, "replacement");
    const hunk = readSinceReview(storage.db, reviewIdFor(storage, scope), "me").hunks.find(
      (unit) => unit.present,
    )!;
    // When it is checked
    await updateHunkApprovals(
      storage,
      reviewIdFor(storage, scope),
      [{ identity: hunk, reviewed: true }],
      secondHead,
    );
    // Then it remains new
    expect(
      readSinceReview(storage.db, reviewIdFor(storage, scope), "me").hunks.find(
        (unit) => unit.present,
      )?.sinceReview,
    ).toEqual("new");
  });

  test("another reviewer's submission does not invalidate my membership", () => {
    // Given my submitted review
    submit();
    // When a colleague submits a newer review
    observe(2, "someone-else");
    // Then my previous review remains usable
    expect(readSinceReview(storage.db, reviewIdFor(storage, scope), "me").review?.id).toEqual(1);
  });

  test("my newer external review invalidates old membership", () => {
    // Given my captured submission
    submit();
    // When my newer external review has no historical base evidence
    observe(2, "ME");
    // Then old flags cannot be described as relative to the newer review
    expect(readSinceReview(storage.db, reviewIdFor(storage, scope), "me")).toMatchObject({
      review: undefined,
      hunks: [],
    });
  });

  test("Biff clears stale labels on a push when GitHub omits the reviewed commit", async () => {
    // Given Biff recorded the comparison base and labeled the original hunks
    submit();
    // And GitHub now returns that review without its commit
    saveReviewReceipt(storage.db, scope, {
      id: 1,
      user: { login: "me" },
      state: "APPROVED",
      body: "Reviewed",
      html_url: current.pr.html_url,
      submitted_at: "2026-11-04T12:00:01Z",
    });
    // When Biff reconciles a push
    await reconcile(secondHead, "replacement");
    // Then Biff leaves both the original and replacement hunks unlabeled
    expect(querySinceReviewHunks(storage.db, reviewIdFor(storage, scope))).toEqual([]);
  });

  test("reading an unlabeled comparison leaves the database unchanged", () => {
    // Given the reader has yet to submit a review
    const reviewId = reviewIdFor(storage, scope);
    const changes = storage.db.query("SELECT total_changes()");
    const before = changes.get();
    // When the reader opens the comparison
    readSinceReview(storage.db, reviewId, "me");
    // Then Biff skips writes to already unlabeled hunks
    expect(changes.get()).toEqual(before);
  });

  test("an implicit review from a standalone comment does not advance history", () => {
    // Given my captured submission
    submit();
    // When GitHub creates an empty review for a standalone comment
    observe(2, "me", "COMMENTED", "");
    // Then the explicit submitted review still defines history
    expect(readSinceReview(storage.db, reviewIdFor(storage, scope), "me").review?.id).toEqual(1);
  });

  test("an explicit inline-only submission establishes history", () => {
    // Given an admitted complete inventory
    const captured = captureSinceReview(storage.db, reviewIdFor(storage, scope), firstHead, base)!;
    // When Biff confirms a comment-only review with no summary
    observe(1, "me", "COMMENTED", "");
    recordSinceReview(
      storage.db,
      reviewIdFor(storage, scope),
      "me",
      1,
      firstHead,
      base,
      captured.units,
    );
    // Then the submission receipt distinguishes it from a standalone comment
    expect(readSinceReview(storage.db, reviewIdFor(storage, scope), "me").review?.id).toEqual(1);
  });

  /** Fail the last receipt write so the test can check that SQLite undoes every earlier write. */
  function rejectComparison() {
    storage.db.run(`CREATE TRIGGER reject_base BEFORE UPDATE OF comparison_base_sha ON pr_reviews
      BEGIN SELECT RAISE(ABORT, 'comparison failed'); END`);
  }

  test("retrying a rolled-back publication preserves a newer identical summary", async () => {
    // Given GitHub accepted version 7 but Biff failed to record its comparison
    const github = reviewer();
    const api = apiClient(createApi(testServices(storage, github, "me")));
    const pr = { repo: "example/repo", number: 1 };
    const draft = { pr, commitId: firstHead, body: "Reviewed", comments: [], version: 7 };
    await api.pr.savePendingReview.mutate(draft);
    const input = {
      ...draft,
      event: "COMMENT" as const,
      baseCommitId: base,
      submissionId: crypto.randomUUID(),
    };
    rejectComparison();
    await expect(api.pr.submitReview.mutate(input)).rejects.toThrow("comparison failed");
    storage.db.run("DROP TRIGGER reject_base");
    // And a second tab saved the same words as version 8
    await api.pr.savePendingReview.mutate({ ...draft, version: 8 });
    // When a fresh service recovers the original review from GitHub
    const restarted = apiClient(createApi(testServices(storage, github, "me")));
    await restarted.pr.submitReview.mutate(input);
    // Then version 8 stays pending
    expect(await restarted.pr.pendingReview.query({ pr })).toMatchObject({
      version: 8,
      body: draft.body,
    });
  });

  test("submissions without a version can recover after the receipt transaction rolls back", async () => {
    // Given a saved review and a database that rejects the comparison after GitHub accepts it
    const github = reviewer();
    const api = apiClient(createApi(testServices(storage, github, "me")));
    const pr = { repo: "example/repo", number: 1 };
    const draft = { pr, commitId: firstHead, body: "Reviewed", comments: [] };
    await api.pr.savePendingReview.mutate({ ...draft, version: 7 });
    storage.db.run("UPDATE prs SET conversation_pr_updated_at=updated_at");
    rejectComparison();
    const input = {
      ...draft,
      event: "COMMENT" as const,
      baseCommitId: base,
      submissionId: crypto.randomUUID(),
    };
    // When Biff fails to record the comparison
    await expect(api.pr.submitReview.mutate(input)).rejects.toThrow("comparison failed");
    // Then Biff rolls back the draft and both receipts together, and a retry completes the submission
    expect((await api.pr.pendingReview.query({ pr })).body).toEqual(draft.body);
    expect(storage.db.query("SELECT * FROM pending_review_receipts").all()).toEqual([]);
    expect(storage.db.query("SELECT * FROM pr_reviews").all()).toEqual([]);
    expect(storage.db.query("SELECT last_review_id FROM pr_user_state").get()).toEqual({
      last_review_id: null,
    });
    expect(storage.db.query("SELECT conversation_pr_updated_at FROM prs").get()).toEqual({
      conversation_pr_updated_at: "2026-01-01T00:00:00Z",
    });
    storage.db.run("DROP TRIGGER reject_base");
    const receipt = await api.pr.submitReview.mutate(input);
    expect((await api.pr.pendingReview.query({ pr })).body).toEqual("");
    expect(readSinceReview(storage.db, reviewIdFor(storage, scope), "me").review?.id).toEqual(
      receipt.id,
    );
  });

  test("a held API submission does not absorb a concurrent base update", async () => {
    // Given a submission held at GitHub
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const github = reviewer();
    const submit = github.submitReview.bind(github);
    github.submitReview = async (...args) => {
      started.resolve();
      await held.promise;
      return submit(...args);
    };
    const api = createApi(testServices(storage, github, "me"));
    const pending = apiClient(api).pr.submitReview.mutate({
      pr: { repo: "example/repo", number: 1 },
      event: "APPROVE",
      commitId: firstHead,
      baseCommitId: base,
      body: "",
      comments: [],
    });
    await started.promise;
    // When the base changes the diff before GitHub returns success
    await reconcile(firstHead, "replacement", "d".repeat(40));
    held.resolve();
    await pending;
    // Then the old submitted inventory is existing and the later hunk stays new
    expect(readSinceReview(storage.db, reviewIdFor(storage, scope), "me").hunks).toMatchObject([
      { sinceReview: "existing", present: false },
      { sinceReview: "new", present: true },
    ]);
  });

  test("a failed API submission preserves the previous review", async () => {
    // Given a successful review followed by new code
    submit();
    await reconcile(secondHead, "replacement");
    const before = readSinceReview(storage.db, reviewIdFor(storage, scope), "me");
    // When GitHub rejects the next submission
    const github = reviewer();
    github.submitReview = async () => {
      throw new Error("Submission rejected");
    };
    const api = createApi(testServices(storage, github, "me"));
    await apiClient(api)
      .pr.submitReview.mutate({
        pr: { repo: "example/repo", number: 1 },
        event: "APPROVE",
        commitId: secondHead,
        baseCommitId: base,
        body: "",
        comments: [],
      })
      .catch(() => undefined);
    // Then neither membership nor the submitted review changes
    expect(readSinceReview(storage.db, reviewIdFor(storage, scope), "me")).toEqual(before);
  });

  test("the next successful submission retires older absent identities", async () => {
    // Given an existing hunk replaced after review
    submit();
    await reconcile(secondHead, "replacement");
    const captured = captureSinceReview(storage.db, reviewIdFor(storage, scope), secondHead, base)!;
    // When the replacement is submitted in the next review
    observe(2, "me");
    recordSinceReview(
      storage.db,
      reviewIdFor(storage, scope),
      "me",
      2,
      secondHead,
      base,
      captured.units,
    );
    // Then only the submitted current identity remains classified
    expect(readSinceReview(storage.db, reviewIdFor(storage, scope), "me").hunks).toMatchObject([
      { sinceReview: "existing", present: true },
    ]);
  });

  test("replaying a successful receipt does not clear later new hunks", async () => {
    // Given a submission already recorded and a subsequent push
    const captured = captureSinceReview(storage.db, reviewIdFor(storage, scope), firstHead, base)!;
    submit();
    await reconcile(secondHead, "replacement");
    const before = readSinceReview(storage.db, reviewIdFor(storage, scope), "me");
    // When a retry recovers the original successful receipt
    recordSinceReview(
      storage.db,
      reviewIdFor(storage, scope),
      "me",
      1,
      firstHead,
      base,
      captured.units,
    );
    // Then its original reset is not repeated
    expect(readSinceReview(storage.db, reviewIdFor(storage, scope), "me")).toEqual(before);
  });

  test("a same-head base change cannot supply the displayed inventory", async () => {
    // Given a displayed head/base pair followed by base reconciliation
    await reconcile(firstHead, "replacement", "d".repeat(40));
    // When the old displayed comparison is captured for submission
    const captured = captureSinceReview(storage.db, reviewIdFor(storage, scope), firstHead, base);
    // Then current hunks cannot masquerade as the old reviewed comparison
    expect(captured).toEqual(undefined);
  });
});
