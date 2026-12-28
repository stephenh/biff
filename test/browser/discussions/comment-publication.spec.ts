import type { Page } from "@playwright/test";
import type { GitHubMethod } from "../../fakes/FakeGitHub";
import { activity } from "../fixtures/activity";
import { recordRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("GitHub comment publication", () => {
  test.use({ reducedMotion: "reduce" });

  test("Retry publishes the retained immutable text with the same submission ID", async ({
    page,
    biff,
  }) => {
    // Given a failed reply retained in the list
    const thread = await openReview(page, biff);
    const attempts = recordRequests(page, "pr.postComment");
    const failure = await failOnGitHub(biff, "postComment");
    await submitReply(page);
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    // When publication becomes available and the user retries
    await biff.fakes.githubFailures.delete.mutate(failure);
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await activity(page, "Activity: Saved").waitFor();
    // Then the exact append intent was retried
    expect(attempts).toMatchObject([{ body: "Immediate reply", replyTo: thread }, attempts[0]!]);
  });

  test("a later cached copy replaces the optimistic receipt without duplication", async ({
    page,
    biff,
  }) => {
    // Given an inline comment that GitHub accepted
    await openReview(page, biff);
    await submitInline(page);
    await activity(page, "Activity: Saved").waitFor();
    // When the reader remounts the review, which reads the conversation again
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page.getByRole("link", { name: "Working Copies", exact: true }).click();
    await page.goBack();
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    // Then exactly one preview contains the published text
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Immediate inline comment" }),
    ).toHaveCount(1);
  });

  test("failed publication can retry from the comment browser's own Activity indicator", async ({
    page,
    biff,
  }) => {
    // Given a failed reply in the still-open review comments browser
    await openReview(page, biff);
    const failure = await failOnGitHub(biff, "postComment");
    await submitReply(page);
    const dialog = page.getByRole("dialog", { name: "Review comments", exact: true });
    await dialog.getByRole("button", { name: /Activity: .*attention/ }).click();
    // When the user retries without dismissing the browser
    await biff.fakes.githubFailures.delete.mutate(failure);
    await dialog.getByRole("button", { name: "Retry", exact: true }).click();
    // Then the same open browser receives the successful acknowledgement
    await expect(
      dialog.getByRole("button", { name: "Activity: Saved", exact: true }),
    ).toBeVisible();
  });

  test("a new inline comment's composer closes while GitHub holds it", async ({ page, biff }) => {
    // Given GitHub holds the next inline comment
    await openReview(page, biff);
    await biff.fakes.githubHolds.create.mutate({ method: "postInlineComment" });

    // When the reader saves a new inline comment
    await submitInline(page);

    // Then the composer closes before GitHub answers
    await expect(page.getByRole("combobox", { name: "Inline comment", exact: true })).toBeHidden();
  });

  test("an accepted inline comment shows in file comments", async ({ page, biff }) => {
    // Given a new inline comment that GitHub accepts
    await openReview(page, biff);
    await submitInline(page);
    await page.getByRole("combobox", { name: "Inline comment", exact: true }).waitFor({
      state: "hidden",
    });

    // When file comments opens
    await page.getByRole("button", { name: /^File comments \(/ }).click();

    // Then the comment is listed once
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Immediate inline comment" }),
    ).toHaveCount(1);
  });

  test("an accepted general PR comment shows in the conversation list", async ({ page, biff }) => {
    // Given a PR-wide comment waiting on GitHub
    await openReview(page, biff);
    const hold = await biff.fakes.githubHolds.create.mutate({ method: "postComment" });
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.getByRole("button", { name: "New PR comment", exact: true }).click();
    await page
      .getByRole("combobox", { name: "Discussion comment", exact: true })
      .fill("Immediate PR comment");
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();

    // When GitHub accepts it
    await biff.fakes.githubHolds.delete.mutate(hold);

    // Then the comment is in the conversation list
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Immediate PR comment" }),
    ).toBeVisible();
  });

  test("an accepted reply follows the existing root in its thread", async ({ page, biff }) => {
    // Given a reply that GitHub accepts
    await openReview(page, biff);
    await submitReply(page);
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).waitFor({
      state: "hidden",
    });

    // When the reader opens the thread again
    await page.locator(".file-comment-thread").filter({ hasText: "Existing thread" }).click();

    // Then the reply follows the root
    await expect(page.locator(".overlay-thread .markdown-text")).toHaveText([
      "Existing thread",
      "Immediate reply",
    ]);
  });

  test("a failed reply keeps its text for when the thread reopens", async ({ page, biff }) => {
    // Given a reply waiting on GitHub
    await openReview(page, biff);
    const hold = await biff.fakes.githubHolds.create.mutate({ method: "postComment" });
    await failOnGitHub(biff, "postComment");
    await submitReply(page);

    // When GitHub rejects it
    await biff.fakes.githubHolds.delete.mutate(hold);
    await activity(page, /Activity: .*attention/).waitFor();
    // And the reader reopens the thread
    await page.locator(".file-comment-thread").filter({ hasText: "Existing thread" }).click();

    // Then the composer still holds the reply
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveValue(
      "Immediate reply",
    );
  });

  test("a reopened thread can't save its reply again while GitHub holds it", async ({
    page,
    biff,
  }) => {
    // Given a reply that GitHub holds
    await openReview(page, biff);
    await biff.fakes.githubHolds.create.mutate({ method: "postComment" });
    await submitReply(page);

    // When the reader reopens the thread
    await page.locator(".file-comment-thread").filter({ hasText: "Existing thread" }).click();

    // Then Post to GitHub is disabled
    await expect(page.getByRole("button", { name: "Post to GitHub", exact: true })).toBeDisabled();
  });

  test("a reopened inline comment can't save again while GitHub holds it", async ({
    page,
    biff,
  }) => {
    // Given a new inline comment that GitHub holds
    await openReview(page, biff);
    await biff.fakes.githubHolds.create.mutate({ method: "postInlineComment" });
    await submitInline(page);

    // When the reader reopens the line's comment
    await page.getByRole("button", { name: /comments? on line 1$/ }).click();

    // Then Post to GitHub is disabled
    await expect(page.getByRole("button", { name: "Post to GitHub", exact: true })).toBeDisabled();
  });
});

/**
 * Open PR 1, which changes the first line of `file.ts`, and wait for the viewer to focus it.
 *
 * Alice's comment on the unchanged second line starts the PR's one existing thread. Returns the
 * comment's GitHub ID; a reply to it sends that ID as `replyTo`.
 */
async function openReview(page: Page, biff: Biff): Promise<number> {
  await biff.fakes.pullRequests.create.mutate({
    alias: "example/repo/1",
    title: "Optimistic publication",
    files: { "file.ts": { before: "old\ncontext\n", after: "new\ncontext\n" } },
  });
  const root = await biff.fakes.comments.create.mutate({
    alias: "example/repo/1",
    author: "alice",
    body: "Existing thread",
    path: "file.ts",
    line: 2,
  });
  await page.goto("/pr/example/repo/1");
  await page.locator("[data-biff-focused]").waitFor();
  return root.id;
}

/** Make GitHub reject calls to `method` until the test deletes the failure. */
async function failOnGitHub(biff: Biff, method: GitHubMethod): Promise<{ id: number }> {
  return biff.fakes.githubFailures.create.mutate({ method, message: "GitHub unavailable" });
}

/** Submit on the first changed line, which has no existing thread. */
async function submitInline(page: Page) {
  await page.keyboard.press("c");
  await page
    .getByRole("combobox", { name: "Inline comment", exact: true })
    .fill("Immediate inline comment");
  await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
}

/** Submit an immutable reply from the shared review-wide browser. */
async function submitReply(page: Page) {
  await page.getByRole("button", { name: "Review comments", exact: true }).click();
  await page.locator(".file-comment-thread").filter({ hasText: "Existing thread" }).click();
  await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("Immediate reply");
  await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
}
