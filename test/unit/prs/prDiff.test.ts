import { describe, expect, test } from "bun:test";
import { createTwoFilesPatch } from "diff";
import { recordLatestHunks, parsePatchHunks } from "../../../src/server/reviews/logicalHunks";
import { beginHunkGeneration } from "../../../src/server/reviews/hunkGenerations";
import { settleReviewReconciliations } from "../../../src/server/reviews/reconciliationJobs";
import { identifyPatchHunks } from "../../../src/shared/diffs/hunkIdentity";
import { commitAt, type FakeGitHub } from "../../fakes/FakeGitHub";
import { reviewIdFor } from "../../support/reviewIds";
import { testContext } from "../../support/testServices";

const pr = { repo: "example/project", number: 12 };
const alias = "example/project/12";
const base = "b".repeat(40);
const first = "a".repeat(40);
const second = "c".repeat(40);

describe("prDiff", () => {
  test("a PR that the inbox synced opens without GitHub", async () => {
    // Given the inbox synced a PR that the reader never opened
    const { caller, github, services } = testContext();
    github.open(alias, { head: first, base, changedFiles: 1, patch: edit("one") });
    await services.inbox.track(pr.repo, pr.number);
    // And GitHub is unavailable
    takeOffline(github);
    // When the reader opens the PR
    const diff = await caller.pr.openDiff({ pr });
    // Then the saved diff, PR and commits are there
    expect(await hunksOf(diff.patch)).toEqual(await hunksOf(edit("one")));
    expect(diff.pr.head.sha).toBe(first);
    expect(diff.commits).toEqual([commitAt(first)]);
    // And no background job has to prepare it
    expect(diff.reconciliation).toBeUndefined();
  });

  test("a later refresh of the same commits keeps the PR ready to open", async () => {
    // Given the inbox synced a PR
    const { caller, github, services } = testContext();
    github.open(alias, { head: first, base, changedFiles: 1, patch: edit("one") });
    await services.inbox.track(pr.repo, pr.number);
    // And the page refreshed its overview, which has the number of commits but not their messages
    await services.prSync.refresh(pr.repo, pr.number);
    // And GitHub is unavailable
    takeOffline(github);
    // When the reader opens the PR
    const diff = await caller.pr.openDiff({ pr });
    // Then the saved commits are still there
    expect(diff.commits).toEqual([commitAt(first)]);
  });

  test("a PR is saved when one of its files only changes whitespace", async () => {
    // Given a PR that edits `a.txt`, and only indents `b.txt`
    const { caller, github, services } = testContext();
    const patch = gitPatch("a.txt", "old\n", "new\n") + gitPatch("b.txt", "line\n", "  line\n");
    github.open(alias, { head: first, base, changedFiles: 2, patch });
    await services.inbox.track(pr.repo, pr.number);
    // When the reader opens the PR
    const diff = await caller.pr.openDiff({ pr });
    // Then it comes from SQLite, without the indented file
    expect(diff.reconciliation).toBeUndefined();
    expect((await hunksOf(diff.patch)).map((hunk) => hunk.path)).toEqual(["a.txt"]);
  });

  test("a PR whose files aren't in path order is saved", async () => {
    // Given a PR whose diff lists `z.txt` before `a.txt`
    const { caller, github, services } = testContext();
    const patch = gitPatch("z.txt", "old\n", "new\n") + gitPatch("a.txt", "old\n", "new\n");
    github.open(alias, { head: first, base, changedFiles: 2, patch });
    await services.inbox.track(pr.repo, pr.number);
    // When the reader opens the PR
    const diff = await caller.pr.openDiff({ pr });
    // Then it comes from SQLite, with its files in order
    expect(diff.reconciliation).toBeUndefined();
    expect((await hunksOf(diff.patch)).map((hunk) => hunk.path)).toEqual(["a.txt", "z.txt"]);
  });

  test("the pending review of a synced PR opens without GitHub", async () => {
    // Given the inbox synced a PR
    const { caller, github, services } = testContext();
    github.open(alias, { head: first, base, changedFiles: 1, patch: edit("one") });
    await services.inbox.track(pr.repo, pr.number);
    // And GitHub is unavailable
    takeOffline(github);
    // When the PR page reads the pending review
    const pending = await caller.pr.pendingReview({ pr });
    // Then it's the empty saved one
    expect(pending.comments).toEqual([]);
  });

  test("the pending review doesn't wait for a sync that is classifying hunks", async () => {
    // Given a PR that changes a multiline import, whose source GitHub is slow to send
    const { caller, github, services } = testContext();
    openImportChange(github);
    const held = github.hold("contents", "file.ts");
    // And the inbox is syncing it
    const sync = services.inbox.track(pr.repo, pr.number);
    // When the PR page reads the pending review
    const pending = await caller.pr.pendingReview({ pr });
    // Then it answers while the sync still waits for the source
    expect(pending.comments).toEqual([]);
    held.release();
    await sync;
  });

  test("opening a PR while a sync is classifying its hunks doesn't delay the pending review", async () => {
    // Given a PR that changes a multiline import, whose source GitHub is slow to send
    const { caller, github, services, storage } = testContext();
    openImportChange(github);
    const held = github.hold("contents", "file.ts");
    // And the inbox's sync is waiting for that source
    const waiting = contentsRequested(github);
    const sync = services.inbox.track(pr.repo, pr.number);
    await waiting;
    // And the reader opens the PR, which starts a job
    await caller.pr.openDiff({ pr });
    // When the PR page reads the pending review
    const pending = await caller.pr.pendingReview({ pr });
    // Then it answers while the sync still waits for the source
    expect(pending.comments).toEqual([]);
    held.release();
    await sync;
    await settleReviewReconciliations(storage);
  });

  test("the pending review after a push doesn't wait for the job of the old head", async () => {
    // Given a PR that changes a multiline import, whose source GitHub is slow to send
    const { caller, github, storage } = testContext();
    const remote = openImportChange(github);
    const held = github.hold("contents", "file.ts");
    // And the reader opened it, so a job is classifying its hunks
    await caller.pr.openDiff({ pr });
    await caller.pr.pendingReview({ pr });
    // And the author pushes
    push(remote, edit("two"));
    // And the reader opens the PR again, which starts a job for the new head
    await caller.pr.openDiff({ pr });
    // When the PR page reads the pending review
    const pending = await caller.pr.pendingReview({ pr });
    // Then it's at the new head, while the old job still waits for the source
    expect(pending.currentHead).toBe(second);
    held.release();
    await settleReviewReconciliations(storage);
  });

  test("the first open of an unsynced PR saves it for the next one", async () => {
    // Given a PR that Biff hasn't heard of
    const { caller, github, storage } = testContext();
    github.open(alias, { head: first, base, changedFiles: 1, patch: edit("one") });
    await caller.pr.openDiff({ pr });
    await settleReviewReconciliations(storage);
    // And GitHub becomes unavailable
    takeOffline(github);
    // When the reader opens it again
    const diff = await caller.pr.openDiff({ pr });
    // Then it comes from SQLite
    expect(await hunksOf(diff.patch)).toEqual(await hunksOf(edit("one")));
  });

  test("a push that Biff hasn't synced yet comes from GitHub", async () => {
    // Given a saved PR
    const { caller, github, services } = testContext();
    const remote = github.open(alias, { head: first, base, changedFiles: 1, patch: edit("one") });
    await services.inbox.track(pr.repo, pr.number);
    // And a push that Biff learned of from the repository's open PRs, which don't include diffs
    push(remote, edit("two"));
    services.prSync.refreshOpenPullRequests(pr.repo);
    await services.prSync.drain();
    // When the reader opens the PR
    const diff = await caller.pr.openDiff({ pr });
    // Then the diff is the pushed one
    expect(diff.pr.head.sha).toBe(second);
    expect(await hunksOf(diff.patch)).toEqual(await hunksOf(edit("two")));
  });

  test("opening a saved PR checks GitHub for a push, even right after another check", async () => {
    // Given a PR that the inbox just synced
    const { caller, github, services } = testContext();
    const remote = github.open(alias, { head: first, base, changedFiles: 1, patch: edit("one") });
    await services.inbox.track(pr.repo, pr.number);
    // And a push that Biff hasn't heard of
    push(remote, edit("two"));
    // When the reader opens the PR
    await caller.pr.openDiff({ pr });
    await services.prSync.drain();
    // Then Biff knows the new head
    expect((await caller.pr.pendingReview({ pr })).currentHead).toBe(second);
  });

  test("a push that only indents a hunk shows the new indentation", async () => {
    // Given a saved PR
    const { caller, github, services } = testContext();
    const remote = github.open(alias, { head: first, base, changedFiles: 1, patch: edit("one") });
    await services.inbox.track(pr.repo, pr.number);
    // And a push that indents the same edit, which keeps its hunk identity
    push(remote, edit("    one"));
    await services.inbox.track(pr.repo, pr.number);
    // When the reader opens the PR
    const diff = await caller.pr.openDiff({ pr });
    // Then the added line is indented
    expect(diff.patch.split("\n").filter((line) => line.startsWith("+"))).toEqual(["+    one"]);
  });

  test("a linked checkout's diff doesn't change the PR's", async () => {
    // Given jj and GitHub choose different copies of a repeated line as the deleted one
    const { caller, github, services, storage } = testContext();
    const remote = github.open(alias, {
      head: first,
      base,
      changedFiles: 1,
      patch: section("@@ -1,3 +1,2 @@\n-same\n same\n end\n"),
    });
    await services.inbox.track(pr.repo, pr.number);
    remote.activity.head = second;
    remote.commits = [commitAt(second)];
    // And the checkout recorded the new head first, from its own diff
    const review = reviewIdFor(storage, alias);
    await recordLatestHunks(
      storage,
      review,
      await parsePatchHunks(section("@@ -1,3 +1,2 @@\n same\n-same\n end\n"), second),
      second,
      "local",
      beginHunkGeneration(storage, review, "local"),
      base,
    );
    await services.inbox.track(pr.repo, pr.number);
    // When the reader opens the PR
    const diff = await caller.pr.openDiff({ pr });
    // Then it deletes the line that GitHub shows
    expect(await hunksOf(diff.patch)).toEqual(await hunksOf(remote.patch));
  });

  test("saved diffs name the lines that only change imports", async () => {
    // Given a PR that adds a specifier to a multiline import, and changes code
    const { caller, github, services } = testContext();
    const before = 'import {\n  a,\n  b,\n  c,\n  d,\n  e,\n} from "pkg";\n\nconst value = 1;\n';
    const after = before.replace("  e,\n", "  e,\n  added,\n").replace("1;", "2;");
    github.open(alias, {
      head: first,
      base,
      changedFiles: 1,
      patch: gitPatch("file.ts", before, after),
      files: { [base]: { "file.ts": before }, [first]: { "file.ts": after } },
    });
    // And the inbox synced it
    await services.inbox.track(pr.repo, pr.number);
    // When the reader opens it
    const diff = await caller.pr.openDiff({ pr });
    // Then only the new specifier is listed
    expect(diff.importLines).toEqual({ "file.ts": ["RIGHT:7"] });
  });

  test("generated files are saved without downloading their source", async () => {
    // Given a PR that changes an import in a generated file, whose source GitHub can't serve
    const { caller, github, services } = testContext();
    const path = "src/AuthorCodegen.ts";
    const patch = gitPatch(path, 'import { a } from "a";\n', 'import { b } from "b";\n');
    github.open(alias, { head: first, base, changedFiles: 1, patch });
    await services.inbox.track(pr.repo, pr.number);
    // When the reader opens it
    const diff = await caller.pr.openDiff({ pr });
    // Then the diff comes from SQLite, without a job
    expect(diff.reconciliation).toBeUndefined();
  });

  test("a diff that GitHub truncated comes from GitHub each time", async () => {
    // Given GitHub counts two changed files but serves only one
    const { caller, github, storage } = testContext();
    github.open(alias, { head: first, base, changedFiles: 2, patch: edit("one") });
    // When the reader opens the PR
    const diff = await caller.pr.openDiff({ pr });
    await settleReviewReconciliations(storage);
    // Then the reader still gets what GitHub served, and a job reports the problem
    expect(diff.patch).toBe(edit("one"));
    expect(diff.reconciliation).toBe(true);
  });

  test("a later sync replaces a job that failed", async () => {
    // Given a job failed because GitHub truncated the diff
    const { caller, github, services, storage } = testContext();
    const remote = github.open(alias, {
      head: first,
      base,
      changedFiles: 2,
      patch: edit("one"),
    });
    await caller.pr.openDiff({ pr });
    await settleReviewReconciliations(storage);
    // And the author pushed a diff that GitHub can serve
    remote.changedFiles = 1;
    push(remote, edit("two"));
    await services.inbox.track(pr.repo, pr.number);
    // When the reader opens the PR
    await caller.pr.openDiff({ pr });
    // Then the old failure is gone
    await expect(caller.review.reconciliation({ review: pr })).rejects.toThrow("Reopen the review");
  });
});

/** Push one commit that changes the PR's whole diff to `patch`. */
function push(remote: ReturnType<FakeGitHub["open"]>, patch: string): void {
  remote.activity.head = second;
  remote.commits = [commitAt(second)];
  remote.patch = patch;
}

/** Open a PR that adds a line to a long multiline import, so classifying it needs the file's source. */
function openImportChange(github: FakeGitHub): ReturnType<FakeGitHub["open"]> {
  const before = 'import {\n  a,\n  b,\n  c,\n  d,\n  e,\n} from "pkg";\n';
  const after = before.replace("  e,\n", "  e,\n  added,\n");
  return github.open(alias, {
    head: first,
    base,
    changedFiles: 1,
    patch: gitPatch("file.ts", before, after),
    files: { [base]: { "file.ts": before }, [first]: { "file.ts": after } },
  });
}

/** Resolve when Biff next asks GitHub for a file's source, before GitHub answers. */
function contentsRequested(github: FakeGitHub): Promise<void> {
  const requested = Promise.withResolvers<void>();
  const contents = github.contents.bind(github);
  github.contents = (...args) => {
    requested.resolve();
    return contents(...args);
  };
  return requested.promise;
}

/** Fail every GitHub read that opening a PR could make. */
function takeOffline(github: FakeGitHub): void {
  for (const method of [
    "pullRequest",
    "pullRequestDiff",
    "patch",
    "commits",
    "comparison",
    "contents",
  ] as const)
    github.fail(method, "GitHub is unavailable");
}

/** The patch's hunks, without the patch's formatting. */
async function hunksOf(patch: string) {
  return (await identifyPatchHunks(patch)).hunks;
}

/** Replace line 2 of `file.txt`. */
function edit(line: string): string {
  return section(`@@ -1,3 +1,3 @@\n top\n-old\n+${line}\n end\n`);
}

/** A patch of `file.txt` with one section. */
function section(text: string): string {
  return `diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n${text}`;
}

/** Git's patch between two versions of a file. */
function gitPatch(path: string, before: string, after: string): string {
  const patch = createTwoFilesPatch(`a/${path}`, `b/${path}`, before, after, "", "", {
    context: 3,
  });
  return `diff --git a/${path} b/${path}\n${patch.slice(patch.indexOf("---"))}`;
}
