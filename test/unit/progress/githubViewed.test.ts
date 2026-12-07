import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeGitHub } from "../../fakes/FakeGitHub";
import { hunkApprovals } from "../../../src/server/progress/logicalHunks";
import { settleReviewReconciliations } from "../../../src/server/reviews/reconciliationJobs";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { Storage } from "../../../src/server/database/storage";
import { createCaller } from "../../../src/server/trpc/router";
import { identifyHunks, type RenderedHunk } from "../../../src/shared/diffs/hunkIdentity";
import type { PullRequestDiff } from "../../../src/shared/pullRequests/pullRequests";
import { parsePatch } from "../../../src/client/viewer/patches";
import { reviewIdFor } from "../../support/reviewIds";
import { testServices } from "../../support/testServices";

describe("githubViewed", () => {
  const pr = { repo: "example/project", number: 12 };
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const patch =
    "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-first();\n+changed();\n@@ -20 +20 @@\n-second();\n+updated();\n";
  let storage: Storage;
  let services: Services;
  let pushed: { path: string; viewed: boolean }[];
  let failing: boolean;
  let hunks: RenderedHunk[];

  beforeEach(async () => {
    storage = new Storage(":memory:");
    pushed = [];
    failing = false;
    const github = new FakeGitHub();
    github.pullRequestDiff = async () => fixture();
    github.pullRequest = async () => fixture().pr;
    github.setFileViewed = async (_repo, _number, path, viewed) => {
      if (failing) throw new Error("GitHub unavailable");
      pushed.push({ path, viewed });
    };
    services = testServices(storage, github);
    services.threadSync.refresh = async () => {};
    hunks = await identifyHunks(parsePatch(patch));
    // Opening the PR records its hunks, which says what the file's completion is.
    await createCaller(services).pr.openDiff({ pr });
    await settleReviewReconciliations(storage);
  });
  afterEach(async () => {
    await stopServices(services);
  });

  test("approving a file's last unreviewed hunk marks it viewed", async () => {
    // Given one of the file's two hunks is approved
    await save([hunks[0]], true);
    // When the reader approves the other one
    await save([hunks[1]], true);
    // Then GitHub marks the file viewed once
    expect(pushed).toEqual([{ path: "file.ts", viewed: true }]);
  });

  test("approving a hunk of an incomplete file pushes nothing", async () => {
    // Given a file with two unreviewed hunks
    // When the reader approves one
    await save([hunks[0]], true);
    // Then GitHub's Viewed checkbox is left alone
    expect(pushed).toEqual([]);
  });

  test("unreviewing a hunk of a reviewed file unmarks it", async () => {
    // Given a reviewed file
    await save(hunks, true);
    // When the reader unreviews one hunk
    await save([hunks[0]], false);
    // Then GitHub unmarks the file after marking it
    expect(pushed).toEqual([
      { path: "file.ts", viewed: true },
      { path: "file.ts", viewed: false },
    ]);
  });

  test("a failed push still saves the approvals", async () => {
    // Given GitHub is failing
    failing = true;
    // When the reader marks the file reviewed
    const saved = save(hunks, true);
    await saved.catch(() => {});
    // Then both approvals are saved
    expect(await hunkApprovals(storage, reviewIdFor(storage, "example/project/12"))).toMatchObject([
      { hash: hunks[0].hash },
      { hash: hunks[1].hash },
    ]);
  });

  test("resending a batch after a failed push marks the file viewed", async () => {
    // Given a file-reviewed batch whose push failed
    failing = true;
    await save(hunks, true).catch(() => {});
    // And GitHub recovers
    failing = false;
    // When Activity's Retry sends the same batch again
    await save(hunks, true);
    // Then GitHub marks the file viewed
    expect(pushed).toEqual([{ path: "file.ts", viewed: true }]);
  });

  test("a local review never pushes", async () => {
    // Given a local review of the same file
    storage.db
      .query("INSERT INTO working_copies (id,name,path) VALUES (?,?,?)")
      .run("workingCopy", "Fixture", "/fixture");
    const local = { workingCopy: "workingCopy", id: "c".repeat(64) };
    // When the reader approves every hunk
    await createCaller(services).review.saveApprovals({
      review: local,
      head,
      changes: hunks.map((identity) => ({ identity: unitIdentity(identity), reviewed: true })),
    });
    // Then GitHub is not called
    expect(pushed).toEqual([]);
  });

  /** Save one file's batch through the API, as the browser does. */
  function save(changed: RenderedHunk[], reviewed: boolean) {
    return createCaller(services).review.saveApprovals({
      review: pr,
      head,
      changes: changed.map((identity) => ({ identity: unitIdentity(identity), reviewed })),
    });
  }

  /** A one-file PR with two plain hunks, so classification needs no file contents. */
  function fixture(): PullRequestDiff {
    return {
      commit: "all",
      commits: [],
      pr: {
        changed_files: 1,
        number: 12,
        title: "Fixture",
        body: "",
        html_url: "",
        state: "open",
        draft: false,
        user: { login: "author" },
        head: { sha: head, ref: "topic" },
        base: { sha: base, ref: "main" },
      },
      patch,
    };
  }
});

/** Only the fields the API accepts, not a rendered hunk's navigation coordinates. */
function unitIdentity(hunk: RenderedHunk) {
  return {
    path: hunk.path,
    hash: hunk.hash,
    oldLine: hunk.oldLine,
    newLine: hunk.newLine,
    duplicate: hunk.duplicate,
  };
}
