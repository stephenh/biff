import { describe, expect, spyOn, test } from "bun:test";
import { hunkApprovals } from "../../../src/server/progress/logicalHunks";
import { waitForReviewComparison } from "../../../src/server/reviews/reconciliationJobs";
import { identifyPatchHunks, type RenderedHunk } from "../../../src/shared/diffs/hunkIdentity";
import { prAlias } from "../../../src/shared/reviews/reviewAliases";
import { reviewIdFor } from "../../support/reviewIds";
import { testContext } from "../../support/testServices";

const pr = { repo: "example/project", number: 12 };
const alias = prAlias(pr.repo, pr.number);
const head = "a".repeat(40);
const patch =
  "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-first();\n+changed();\n@@ -20 +20 @@\n-second();\n+updated();\n";

describe("githubViewed", () => {
  test("approving a file's last unreviewed hunk marks it viewed", async () => {
    // Given one of the file's two hunks is approved
    const { save, hunks, viewed, pushes } = await openReview();
    await save([hunks[0]], true);
    expect(pushes).toHaveBeenCalledTimes(0);
    // When the reader approves the other one
    await save([hunks[1]], true);
    // Then GitHub marks the file viewed once
    expect(viewed).toEqual({ "file.ts": true });
    expect(pushes).toHaveBeenCalledTimes(1);
  });

  test("approving only part of a file skips the Viewed update", async () => {
    // Given a file with two unreviewed hunks
    const { save, hunks, viewed, pushes } = await openReview();
    // When the reader approves one
    await save([hunks[0]], true);
    // Then GitHub's Viewed checkbox is left alone
    expect(viewed).toEqual({});
    expect(pushes).toHaveBeenCalledTimes(0);
  });

  test("unreviewing a hunk of a reviewed file unmarks it", async () => {
    // Given a reviewed file
    const { save, hunks, viewed, pushes } = await openReview();
    await save(hunks, true);
    expect(viewed).toEqual({ "file.ts": true });
    expect(pushes).toHaveBeenCalledTimes(1);
    // When the reader unreviews one hunk
    await save([hunks[0]], false);
    // Then GitHub unmarks the file after marking it
    expect(viewed).toEqual({ "file.ts": false });
    expect(pushes).toHaveBeenCalledTimes(2);
  });

  test("Biff saves approvals even when GitHub rejects the Viewed update", async () => {
    // Given GitHub rejects changes to Viewed
    const { github, storage, save, hunks } = await openReview();
    github.fail("setFileViewed", "GitHub unavailable");
    // When the reader marks the file reviewed
    await expect(save(hunks, true)).rejects.toThrow("GitHub unavailable");
    // Then both approvals are saved
    expect(await hunkApprovals(storage, reviewIdFor(storage, alias))).toMatchObject([
      { hash: hunks[0].hash },
      { hash: hunks[1].hash },
    ]);
  });

  test("retrying the same approvals after a failed Viewed update marks the file viewed", async () => {
    // Given GitHub rejected the first push
    const { github, save, hunks, viewed, pushes } = await openReview();
    const failure = github.fail("setFileViewed", "GitHub unavailable");
    await expect(save(hunks, true)).rejects.toThrow("GitHub unavailable");
    expect(viewed).toEqual({});
    // And GitHub recovers
    failure.stop();
    // When Activity's Retry sends the same batch again
    await save(hunks, true);
    // Then GitHub marks the file viewed once
    expect(viewed).toEqual({ "file.ts": true });
    expect(pushes).toHaveBeenCalledTimes(1);
  });

  test("approving a local file never updates GitHub's Viewed checkbox", async () => {
    // Given a local review of a two-hunk file
    const { storage, caller, github } = testContext();
    const { hunks } = await identifyPatchHunks(patch);
    const pushes = spyOn(github, "setFileViewed");
    storage.db
      .query("INSERT INTO working_copies (id,name,path) VALUES (?,?,?)")
      .run("workingCopy", "Fixture", "/fixture");
    const local = { workingCopy: "workingCopy", id: "c".repeat(64) };
    // When the reader approves every hunk
    await caller.review.saveApprovals({
      review: local,
      head,
      changes: hunks.map((identity) => ({ identity, reviewed: true })),
    });
    // Then Biff sends no Viewed update
    expect(pushes).toHaveBeenCalledTimes(0);
  });
});

/** Open a two-hunk file and let Biff record which hunks count toward completion. */
async function openReview() {
  const { storage, github, caller } = testContext();
  const { viewed } = github.open(alias, { head, patch, changedFiles: 1 });
  // The checkbox alone can't show duplicate writes. Install the spy before `github.fail` wraps it
  // so it counts only Viewed updates that reach the fake, excluding attempts the fault rejects.
  const pushes = spyOn(github, "setFileViewed");
  const { hunks } = await identifyPatchHunks(patch);
  await caller.pr.openDiff({ pr });
  await waitForReviewComparison(storage, alias);
  return { storage, github, hunks, viewed, pushes, save };

  /** Save one file's batch through the API, as the browser does. */
  function save(changed: RenderedHunk[], reviewed: boolean) {
    return caller.review.saveApprovals({
      review: pr,
      head,
      changes: changed.map((identity) => ({ identity, reviewed })),
    });
  }
}
