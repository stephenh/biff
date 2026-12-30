import { reviewIdFor } from "../../support/reviewIds";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeGitHub } from "../../fakes/FakeGitHub";
import { recordLatestHunks, updateHunkApprovals } from "../../../src/server/progress/logicalHunks";
import { beginHunkGeneration } from "../../../src/server/progress/hunkGenerations";
import { findOrCreateReview, recordPullRequest } from "../../../src/server/reviews/reviews";
import { Storage } from "../../../src/server/database/storage";
import type { HunkIdentity } from "../../../src/shared/diffs/hunkIdentity";
import type { StackedPullRequest } from "../../../src/shared/pullRequests/pullRequests";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { replyToThread } from "../../../src/server/discussions/discussionActions";
import { createCaller } from "../../../src/server/trpc/router";
import { testServices } from "../../support/testServices";

describe("prStackActivity", () => {
  let storage: Storage;
  let github: FakeGitHub;
  let services: Services;
  const pr = { repo: "example/project", number: 10 };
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
      author: "author",
      patch:
        "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n",
      files: { [base]: { "file.ts": "old\n" }, [head]: { "file.ts": "new\n" } },
    });
    github.open("Example/Project/20", {
      title: "Top",
      head: "c".repeat(40),
      base: head,
      baseRef: "first",
      headRef: "second",
    });
    services = testServices(storage, github);
    // Stack progress comes from saved hunks; reading a diff would make it needlessly expensive.
    github.pullRequestDiff = async () => {
      throw new Error("Stack progress must not read a diff");
    };
  });
  afterEach(async () => {
    await stopServices(services);
  });

  test("counts only a PR's current reviewable hunks", async () => {
    // Given one approved hunk, an untouched hunk, and a hunk in an auto-reviewed file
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
    // And an approval for a hunk that is no longer in the PR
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

    // When the stack loads for a repository name in a different case
    const result = await activity();

    // Then only the two reviewable hunks count, and one is approved
    expect(result[0].progress).toEqual({ reviewed: 1, total: 2 });
  });

  test("omits progress when Biff has never compared the PR", async () => {
    // Given no stored comparison for either PR
    // When the stack loads
    const result = await activity();

    // Then both PRs omit their progress, rather than report zero hunks
    expect(result).toEqual([
      { number: 10, title: "Base", unreadThreads: 0 },
      { number: 20, title: "Top", unreadThreads: 0 },
    ]);
  });

  test("omits progress when the author has pushed since the last comparison", async () => {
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

    // When the stack loads
    const result = await activity();

    // Then the PR has no progress
    expect(result[0].progress).toBeUndefined();
  });

  test("omits progress when the PR's base has changed since the last comparison", async () => {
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

    // When the stack loads
    const result = await activity();

    // Then the PR has no progress
    expect(result[0].progress).toBeUndefined();
  });

  test("reports zero hunks when a compared PR has none to review", async () => {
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

    // When the stack loads
    const result = await activity();

    // Then the stack reports zero of zero hunks
    expect(result[0].progress).toEqual({ reviewed: 0, total: 0 });
  });

  test("counts a thread where an agent replied privately", async () => {
    // Given a private thread the reader started on the bottom PR
    const thread = await startThread();
    // When an agent replies in Biff
    await replyToThread(storage, scope, thread, "Fixed.", undefined, "agent");
    // Then only the bottom PR has an unread thread
    expect((await activity()).map((entry) => entry.unreadThreads)).toEqual([1, 0]);
  });

  test("leaves out a private thread that holds only the reader's messages", async () => {
    // Given a private thread without an agent's reply
    await startThread();
    // When the stack loads
    const result = await activity();
    // Then the PR has no unread threads
    expect(result[0].unreadThreads).toEqual(0);
  });

  test("leaves out an agent's reply after the reader reads it", async () => {
    // Given a private thread with an agent's reply
    const thread = await startThread();
    const replied = await replyToThread(storage, scope, thread, "Fixed.", undefined, "agent");
    // When the reader marks the reply read
    const reply = replied.threads[0].messages.at(-1)!;
    await caller().review.saveCommentReads({ review: pr, keys: [`local:${reply.id}`] });
    // Then the PR has no unread threads
    expect((await activity())[0].unreadThreads).toEqual(0);
  });

  test("counts a published thread once when a teammate and an agent both replied", async () => {
    // Given a Biff thread the reader published to GitHub
    const thread = await startThread();
    const published = await caller().review.publishThread({ review: pr, threadId: thread });
    // And a teammate's reply on GitHub
    github.pullRequests[0].published.inline.push({
      id: 9001,
      body: "Agreed",
      user: { login: "teammate" },
      html_url: "",
      created_at: "2026-01-01T00:00:00Z",
      in_reply_to_id: published.threads[0].messages[0].published!.id,
    });
    await services.prReads.refresh(pr.repo, pr.number);
    // And an agent's private reply
    await replyToThread(storage, scope, thread, "Fixed.", undefined, "agent");
    // When the stack loads
    const result = await activity();
    // Then the two replies count as one unread thread
    expect(result[0].unreadThreads).toEqual(1);
  });

  test("counts each unread general comment as its own thread", async () => {
    // Given the reader wrote the bottom PR
    github.pr(scope).summary.author.login = github.login;
    // And a teammate left two general comments
    github
      .pr(scope)
      .published.comments.push(
        { id: 9001, body: "One", user: { login: "teammate" }, html_url: "" },
        { id: 9002, body: "Two", user: { login: "teammate" }, html_url: "" },
      );
    await services.prReads.refresh(pr.repo, pr.number);
    // When the stack loads
    const result = await activity();
    // Then both count, as they do on the PR page
    expect(result[0].unreadThreads).toEqual(2);
  });

  /** Refresh the stack from GitHub, then read its PRs from SQLite, as the browser does. */
  async function activity(): Promise<StackedPullRequest[]> {
    // The repository name's case differs from the saved alias, as it can in a URL.
    services.prReads.stack("Example/Project", 10, true);
    await services.prReads.drain();
    return services.prReads.stack("Example/Project", 10).data!.pulls;
  }

  function caller() {
    return createCaller(services);
  }

  /** Start a private thread on the bottom PR as the reader, and return its ID. */
  async function startThread(): Promise<string> {
    // Biff rejects comments on unknown commits, so record the PR's commit first.
    await recordPullRequest(storage, scope, [head], false, head);
    const discussion = await caller().review.createThread({
      review: pr,
      path: "file.ts",
      line: 1,
      side: "RIGHT",
      commitId: head,
      baseCommitId: base,
      body: "Rename this",
      submissionId: "10000000-0000-4000-8000-000000000001",
    });
    return discussion.threads[0].id;
  }
});
