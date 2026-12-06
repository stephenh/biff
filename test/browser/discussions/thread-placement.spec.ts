import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { filesFromPatch } from "../../fakes/FakeWorkingCopyProvider";
import { failRequests, holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Published thread placement", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("published-thread re-anchoring moves its Biff marker before the save completes", async ({
    page,
    biff,
  }) => {
    // Given a published thread, and a push that changes its line
    await createUnmatchedThread(biff);
    // And a held Biff attachment write
    const held = await holdRequests(page, "pr.reanchorThread");
    const started = page.waitForRequest((request) => request.url().includes("pr.reanchorThread"));
    await page.goto("/pr/example/project/12");

    // When choosing a new location without editing the published GitHub comment
    await attachToLineEight(page);
    await started;

    // Then the marker moves immediately, without waiting for the held request
    await expect(
      page.getByRole("button", { name: "1 comment on line 8", exact: true }),
    ).toBeVisible();
    await held.release();
  });

  test("failed published-thread placement keeps it unmatched and supports retry", async ({
    page,
    biff,
  }) => {
    // Given a published thread, and a push that changes its line
    await createUnmatchedThread(biff);
    // And its Biff attachment write will fail
    const failing = await failRequests(page, "pr.reanchorThread", "Anchor save rejected");
    await page.goto("/pr/example/project/12");

    // When the new attachment fails, then its persistent retry succeeds
    await attachToLineEight(page);
    await page
      .locator(".activity-panel .activity-failure")
      .filter({ hasText: "Anchor save rejected" })
      .first()
      .waitFor({ state: "attached" });
    await page
      .getByRole("button", { name: "1 comment on line 8", exact: true })
      .waitFor({ state: "detached" });
    await failing.stop();
    await page
      .getByRole("button", { name: /Activity: .*attention/ })
      .first()
      .click();
    await page
      .getByRole("dialog", { name: "Activity" })
      .getByRole("button", { name: "Retry", exact: true })
      .click();

    // Then the original GitHub thread appears at the newly acknowledged Biff location
    await expect(
      page.getByRole("button", { name: "1 comment on line 8", exact: true }),
    ).toBeVisible();
  });

  test("matched published threads have no manual placement control", async ({ page, biff }) => {
    // Given a published thread attached to the current hunk
    await createPullRequest(biff);
    await comment(biff, "Already attached.");
    await page.goto("/pr/example/project/12");

    // When opening its inline thread
    await page.getByRole("button", { name: /^\d+ (unread )?comments? on line 3$/ }).click();
    await page.getByRole("dialog", { name: "Comment thread", exact: true }).waitFor();

    // Then the published thread does not ask the reader to place it again
    await expect(page.getByRole("button", { name: "Choose new line", exact: true })).toHaveCount(0);
  });
});

const alias = "example/project/12";

/** `demo.diff`, whose files are `src/reviews.ts`, `schema/review.graphql` and `settings.json`. */
const demoPatch = readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8");

/** Open my PR 12, "Improve the viewer", whose one commit is `demo.diff`. */
async function createPullRequest(biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "Improve the viewer",
    author: "reviewer",
    files: filesFromPatch(demoPatch),
    patch: demoPatch,
  });
}

/** Add the reader's own GitHub comment on line 3 of `src/reviews.ts`, where `PAGE_SIZE` changes. */
async function comment(biff: Biff, body: string): Promise<void> {
  await biff.fakes.comments.create.mutate({
    alias,
    author: "reviewer",
    body,
    path: "src/reviews.ts",
    line: 3,
  });
}

/**
 * Publish "A published question." on line 3, then push a head that sets `PAGE_SIZE` to 60.
 *
 * The thread's hunk no longer matches the new diff, so Biff asks the reader to place it.
 */
async function createUnmatchedThread(biff: Biff): Promise<void> {
  await createPullRequest(biff);
  await comment(biff, "A published question.");
  const patch = demoPatch.replace("+const PAGE_SIZE = 50;", "+const PAGE_SIZE = 60;");
  await biff.fakes.pushes.create.mutate({
    alias,
    head: "d".repeat(40),
    files: filesFromPatch(patch),
    patch,
  });
}

/** Open the published question from Review comments, and attach it to the addition on line 8. */
async function attachToLineEight(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Review comments", exact: true }).click();
  await page.locator(".file-comment-thread").filter({ hasText: "A published question." }).click();
  await page.getByRole("button", { name: "Choose new line", exact: true }).click();
  await page.locator('[data-content] > [data-line="8"][data-line-type="change-addition"]').click();
  await page.keyboard.press("c");
  await page.getByRole("button", { name: "Attach thread here", exact: true }).click();
}
