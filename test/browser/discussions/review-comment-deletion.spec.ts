import type { Page } from "@playwright/test";
import { activity } from "../fixtures/activity";
import { failRequests, holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Pending comment deletion", () => {
  test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

  test("deletion closes the modal and updates the list before the save completes", async ({
    page,
    biff,
  }) => {
    // Given a saved review comment opened from the review-wide list
    await stageComments(page, biff);
    await holdRequests(page, "pr.savePendingReview");
    await openPendingComment(page);
    await page.screenshot({ path: "/tmp/opencode/biff-review-comment-delete-desktop.png" });
    // When its pending comment is deleted with the save held
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    // Then unrelated comments remain usable without waiting for persistence
    await expect(page.locator(".file-comment-thread .markdown-text")).toHaveText(
      "Keep this pending comment",
    );
  });

  test("deletion persists without removing the summary or other pending comments", async ({
    page,
    biff,
  }) => {
    // Given an open saved review comment
    await stageComments(page, biff);
    await openPendingComment(page);
    // When deletion is acknowledged and the page reloads
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await activity(page, "Activity: Saved").waitFor();
    await page.reload();
    await page.locator(".pr-title-button").click();
    // Then only the selected comment was removed from the saved draft
    expect(await biff.api.pr.pendingReview.query({ pr })).toMatchObject({
      commitId: head,
      body: "Keep the review summary",
      comments: [
        {
          id: keptId,
          path: "file.ts",
          line: 2,
          side: "RIGHT",
          body: "Keep this pending comment",
          commitId: head,
          baseCommitId: base,
        },
      ],
    });
  });

  test("failed deletion stays in the browser draft until it is saved", async ({ page, biff }) => {
    // Given a pending-comment deletion rejected by the server
    await stageComments(page, biff);
    await failRequests(page, "pr.savePendingReview", "Draft save unavailable");
    await openPendingComment(page);
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await activity(page, /Activity: .*attention/).waitFor();
    // When the comments browser opens again
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    // Then the draft still shows the reader's deletion, which Retry will save
    await expect(page.locator(".file-comment-thread .markdown-text")).toHaveText(
      "Keep this pending comment",
    );
  });

  test("Retry completes a failed deletion after leaving the review", async ({ page, biff }) => {
    // Given a failed deletion whose modal has closed
    await stageComments(page, biff);
    const failing = await failRequests(page, "pr.savePendingReview", "Draft save unavailable");
    await openPendingComment(page);
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await activity(page, /Activity: .*attention/).waitFor();
    // And the reader navigates away from the review
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page.getByRole("link", { name: "Working Copies", exact: true }).click();
    // When persistence recovers and the retained operation is retried
    await failing.stop();
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await activity(page, "Activity: Saved").waitFor();
    await page.goBack();
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    // Then the deleted comment is absent after remounting
    await expect(page.locator(".file-comment-thread .markdown-text")).toHaveText(
      "Keep this pending comment",
    );
  });

  test("a new unsaved comment does not expose a pending-comment deletion action", async ({
    page,
    biff,
  }) => {
    // Given a fresh composer rather than a saved review comment
    await stageComments(page, biff);
    await page.keyboard.press("j");
    await page.keyboard.press("j");
    await page.keyboard.press("c");
    // When its actions are shown
    await page.getByRole("combobox", { name: "Inline comment", exact: true }).waitFor();
    // Then no pending comment can be deleted
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
  });

  test("the saved-comment Delete CTA fits a narrow modal", async ({ page, biff }) => {
    // Given a saved review comment on a narrow screen
    await stageComments(page, biff);
    await page.setViewportSize({ width: 540, height: 900 });
    await openPendingComment(page);
    // When the modal actions are laid out
    await page.screenshot({ path: "/tmp/opencode/biff-review-comment-delete-narrow.png" });
    // Then the Delete CTA stays within the modal
    expect(
      await page
        .locator(".comment-overlay")
        .evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth),
    ).toBe(true);
  });

  test("two quick deletions both reach the saved draft", async ({ page, biff }) => {
    // Given the first pending comment is deleted while its save is held
    await stageComments(page, biff);
    const held = await holdRequests(page, "pr.savePendingReview");
    await openPendingComment(page);
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await held.waitForHeld(1);
    // When the remaining comment is deleted before the first save completes
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page
      .locator(".file-comment-thread")
      .filter({ hasText: "Keep this pending comment" })
      .click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await held.waitForHeld(2);
    await held.release();
    // Then both deletion intents reach the saved draft, once the second save's short delay passes
    await expect
      .poll(async () => (await biff.api.pr.pendingReview.query({ pr })).comments)
      .toEqual([]);
  });

  test("a failed removal preserves text edited while the save was pending", async ({
    page,
    biff,
  }) => {
    // Given a pending-comment deletion waiting on persistence
    await stageComments(page, biff);
    const held = await holdRequests(page, "pr.savePendingReview");
    await openPendingComment(page);
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await held.waitForHeld(1);
    // And a newer summary edit made while that request is pending
    await page.locator(".pr-title-button").click();
    await page
      .getByRole("combobox", { name: "Review summary", exact: true })
      .fill("Keep my newer summary");
    // When the queued saves fail
    await held.fail("Draft save unavailable");
    await activity(page, /Activity: .*attention/).waitFor();
    // Then rollback does not erase the newer summary draft
    await expect(page.getByRole("combobox", { name: "Review summary", exact: true })).toHaveValue(
      "Keep my newer summary",
    );
  });
  test("a saved review comment shows the pending review badge", async ({ page, biff }) => {
    // Given a comment saved for the next review
    await stageComments(page, biff);
    // When the reader reopens the draft
    await openPendingComment(page);
    // Then the header uses the draft marker for the pending review
    await expect(page.locator('.comment-header [data-thread-type="draft"]')).toHaveText(
      "Pending review",
    );
  });
});

const pr = { repo: "example/repo", number: 1 };
const head = "a".repeat(40);
const base = "b".repeat(40);
/** The pending comments' IDs. The browser creates them as UUIDs, and the server rejects other IDs. */
const deletedId = "00000000-0000-4000-8000-000000000001";
const keptId = "00000000-0000-4000-8000-000000000002";

/**
 * Open PR 1 with a saved pending review: a summary and two pending comments on `file.ts`.
 *
 * The draft's version is 1. The browser saves with the current time as the version, which is newer.
 */
async function stageComments(page: Page, biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias: "example/repo/1",
    title: "Pending comments",
    head,
    base,
    files: {
      "file.ts": { before: "old\ncontext\nuntouched\n", after: "new\ncontext\nuntouched\n" },
    },
  });
  await biff.api.pr.savePendingReview.mutate({
    pr,
    commitId: head,
    body: "Keep the review summary",
    version: 1,
    comments: [
      { id: deletedId, line: 1, body: "Delete this pending comment" },
      { id: keptId, line: 2, body: "Keep this pending comment" },
    ].map((comment) => ({
      ...comment,
      path: "file.ts",
      side: "RIGHT" as const,
      commitId: head,
      baseCommitId: base,
    })),
  });
  await page.goto("/pr/example/repo/1");
  await page.locator("[data-biff-focused]").waitFor();
}

/** Open a pending comment through the same path as the PR-wide comments browser. */
async function openPendingComment(page: Page) {
  await page.getByRole("button", { name: "Review comments", exact: true }).click();
  await page
    .locator(".file-comment-thread")
    .filter({ hasText: "Delete this pending comment" })
    .click();
  await page.getByRole("dialog", { name: "Review comment", exact: true }).waitFor();
}
