import type { Page } from "@playwright/test";
import { activity } from "../fixtures/activity";
import { failRequests, holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("PR comment resolution", () => {
  test("the three automated PR comments start collapsed", async ({ page, biff }) => {
    // Given bot and human PR comments without saved choices
    await createComments(biff);
    // When the comment list opens
    await openComments(page);
    // Then only the automated messages are collapsed
    await expect(page.locator(".file-comment-collapsed-body")).toHaveText([
      "Linear issue",
      "Audit passed",
      "Preview deployed",
    ]);
  });

  test("resolving collapses immediately while other comments remain usable", async ({
    page,
    biff,
  }) => {
    // Given a held resolution request
    await createComments(biff);
    await openComments(page);
    await holdRequests(page, "pr.resolveComment");

    // When resolving the human comment and opening another comment
    await page.getByRole("button", { name: "Resolve comment", exact: true }).click();
    await expect(page.locator(".file-comment-collapsed-body")).toHaveText([
      "Linear issue",
      "Audit passed",
      "Preview deployed",
      "Human question",
    ]);
    await page.locator(".file-comment-thread").filter({ hasText: "Linear issue" }).click();

    // Then the other comment opens before the save completes
    await expect(page.getByRole("button", { name: "Reopen comment", exact: true })).toBeVisible();
  });

  test("reopening shows immediately while the resolution is still pending", async ({
    page,
    biff,
  }) => {
    // Given a held initial resolution
    await createComments(biff);
    await openComments(page);
    await holdRequests(page, "pr.resolveComment");
    await page.getByRole("button", { name: "Resolve comment", exact: true }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Human question" }).click();

    // When reopening before the first save finishes
    await page.getByRole("button", { name: "Reopen comment", exact: true }).click();

    // Then the comment is open again before either request completes
    await expect(page.getByRole("button", { name: "Resolve comment", exact: true })).toBeVisible();
  });

  test("failed resolution rolls back and remains retryable after closing", async ({
    page,
    biff,
  }) => {
    // Given a rejected resolution
    await createComments(biff);
    await openComments(page);
    const failing = await failRequests(page, "pr.resolveComment", "Resolution unavailable");
    await page.getByRole("button", { name: "Resolve comment", exact: true }).click();
    await expect(activity(page, "Activity: 1 operation needs attention")).toBeVisible();
    await expect(page.getByRole("button", { name: "Resolve comment", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();
    // And the server recovers
    await failing.stop();

    // When retrying from global feedback after the modal unmounts
    await activity(page, "Activity: 1 operation needs attention").click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the retained intent is saved
    await expect.poll(() => resolvedChoice(biff, "Human question")).toBe(true);
  });

  test("a reopened bot comment remains open after reload", async ({ page, biff }) => {
    // Given an automatically collapsed comment
    await createComments(biff);
    await openComments(page);
    await page.locator(".file-comment-thread").filter({ hasText: "Linear issue" }).click();

    // When reopening it and loading the review again
    await page.getByRole("button", { name: "Reopen comment", exact: true }).click();
    await expect.poll(() => resolvedChoice(biff, "Linear issue")).toBe(false);
    await page.reload();
    await page.getByRole("button", { name: "Review comments", exact: true }).click();

    // Then its full body is visible rather than automatically collapsed again
    await expect(page.locator(".file-comment-card .markdown-text")).toHaveText([
      "Linear issue",
      "Human question",
    ]);
  });
});

const pr = { repo: "example/repo", number: 1 };

/** Open my PR 1, with three bot comments and one from alice. */
async function createComments(biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias: "example/repo/1",
    title: "My change",
    author: "reviewer",
    files: { "a.ts": { before: "old\n", after: "new\n" } },
  });
  for (const [author, body] of [
    ["linear-code[bot]", "Linear issue"],
    ["homebound-team-bot", "Audit passed"],
    ["homebound-team-bot", "Preview deployed"],
    ["alice", "Human question"],
  ])
    await biff.fakes.comments.create.mutate({ alias: "example/repo/1", author, body });
}

/**
 * Open PR 1's review comments, which list every comment.
 *
 * The inbox's unread badge would list only alice's question, because Biff reads bot comments for me.
 */
async function openComments(page: Page): Promise<void> {
  await page.goto("/pr/example/repo/1");
  await page.getByRole("button", { name: "Review comments", exact: true }).click();
  await page.locator(".file-comment-card").first().waitFor();
}

/** Whether the server saved the general comment with this text as resolved; undefined if the reader never chose. */
async function resolvedChoice(biff: Biff, body: string): Promise<boolean | undefined> {
  const conversation = await biff.api.pr.conversation.query({ pr });
  return conversation.data?.comments.find((comment) => comment.body === body)?.biffResolved;
}
