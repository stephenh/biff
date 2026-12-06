import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { filesFromPatch } from "../../fakes/FakeWorkspaceProvider";
import { holdResponses } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Local threads on a PR", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("publishing a local thread replaces its unpublished label with a GitHub receipt", async ({
    page,
    biff,
  }) => {
    // Given a PR with an unpublished local note
    await createPullRequest(biff);
    await startThread(biff);
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();
    await expect(
      page.getByRole("dialog").getByText("Local", { exact: true }).first(),
    ).toBeVisible();

    // When the user explicitly publishes the saved thread
    await page.getByRole("button", { name: "Publish to PR", exact: true }).click();
    const link = page.getByRole("dialog").getByRole("link", { name: "GitHub", exact: true });
    await link.first().waitFor();

    // Then the publication status links to the actual GitHub comment
    const github = await biff.fakes.pullRequests.read.query({ alias });
    await expect(link.first()).toHaveAttribute("href", github.published.inline[0]!.html_url);
  });

  test("a local reply to a published thread is explicitly labeled unpublished", async ({
    page,
    biff,
  }) => {
    // Given a local thread whose root has been published
    await createPullRequest(biff);
    await startThread(biff);
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();
    await page.getByRole("button", { name: "Publish to PR", exact: true }).click();
    await expect(
      page.getByRole("dialog").getByRole("link", { name: "GitHub", exact: true }).first(),
    ).toBeVisible();

    // When another reply is saved only in Biff
    await page
      .getByRole("textbox", { name: "Thread reply", exact: true })
      .fill("This reply is still local.");
    await page.getByRole("button", { name: "Save locally", exact: true }).click();
    await expect(page.locator(".comment-detail")).toHaveCount(0);
    await page.locator(".file-comment-thread").click();

    // Then that reply has its own unpublished badge despite the published root
    await expect(
      page
        .getByRole("dialog")
        .locator("article")
        .filter({ hasText: "This reply is still local." })
        .getByText("Local", { exact: true }),
    ).toBeVisible();
  });

  test("a retry after a lost response saves a local comment once", async ({ page, biff }) => {
    // Given the server saves the next local comment but its response is lost
    await createPullRequest(biff);
    const lost = await holdResponses(page, "review.createThread");
    await page.goto("/pr/example/project/12");
    await page.locator('[data-content] > [data-line-index="3,2"]').click();
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment", { exact: true }).fill("Save this once.");
    await page.getByRole("button", { name: "Save locally", exact: true }).click();
    await lost.answered;
    await lost.lose("Response lost");
    await activityFailure(page, "Response lost");

    // When the reader retries from Activity
    await retryInActivity(page);
    await expect(page.getByLabel("Inline comment", { exact: true })).toBeHidden();

    // Then the server holds the comment once
    const discussion = await biff.api.review.discussion.query({ review: pr });
    expect(
      discussion.threads.flatMap((thread) =>
        thread.messages.filter((message) => message.body === "Save this once."),
      ).length,
    ).toEqual(1);
  });

  test("a local message can't be edited while its thread is publishing", async ({ page, biff }) => {
    // Given a PR with an unpublished local note
    await createPullRequest(biff);
    await startThread(biff);
    // And GitHub holds the publication
    const hold = await biff.fakes.githubHolds.create.mutate({ method: "postInlineComment" });
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();

    // When the reader publishes the thread
    await page.getByRole("button", { name: "Publish to PR", exact: true }).click();

    // Then its message can't be edited until the publication finishes
    await expect(
      page.getByRole("dialog").getByRole("button", { name: "Edit", exact: true }),
    ).toBeDisabled();
    await biff.fakes.githubHolds.delete.mutate(hold);
  });

  test("a published local thread is listed once after a reload", async ({ page, biff }) => {
    // Given a PR with an unpublished local note
    await createPullRequest(biff);
    await startThread(biff);
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").click();
    // And the reader publishes it
    await page.getByRole("button", { name: "Publish to PR", exact: true }).click();
    await expect(
      page.getByRole("dialog").getByRole("link", { name: "GitHub", exact: true }).first(),
    ).toBeVisible();

    // When the reader reloads and opens Review comments again
    await page.reload();
    await page.getByRole("button", { name: "Review comments", exact: true }).click();

    // Then the list shows the one local thread, not a second GitHub copy
    await expect(page.getByText("1 thread · 1 unresolved", { exact: true })).toBeVisible();
  });

  test("another person's GitHub reply shows under their login", async ({ page, biff }) => {
    // Given a published local thread that alice answered on GitHub
    await createPullRequest(biff);
    await aliceReplies(biff, await startThread(biff));

    // When the reader opens the thread from Review comments
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").click();

    // Then alice's reply names her rather than the reader
    await expect(
      page
        .getByRole("dialog")
        .locator("article")
        .filter({ hasText: "Zero is fine here." })
        .getByText("alice", { exact: true }),
    ).toBeVisible();
  });

  test("the reader can mark another person's GitHub reply read", async ({ page, biff }) => {
    // Given a published local thread that alice answered on GitHub
    await createPullRequest(biff);
    const reply = await aliceReplies(biff, await startThread(biff));
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").click();

    // When the reader marks alice's reply read
    await page.getByRole("button", { name: "Mark comment read", exact: true }).click();

    // Then the inbox's receipts hold her reply's GitHub key
    await expect
      .poll(async () => (await biff.api.review.discussion.query({ review: pr })).commentReads)
      .toEqual([`github:${reply}`]);
  });
});

const alias = "example/project/12";
const pr = { repo: "example/project", number: 12 };

/** PR 12's head and base. A new thread's anchor names both. */
const head = "a".repeat(40);
const base = "b".repeat(40);

/** `demo.diff`, whose files are `src/reviews.ts`, `schema/review.graphql` and `settings.json`. */
const demoPatch = readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8");

/** Open my PR 12, "Improve the viewer", whose one commit is `demo.diff`. */
async function createPullRequest(biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "Improve the viewer",
    author: "reviewer",
    head,
    base,
    files: filesFromPatch(demoPatch),
    patch: demoPatch,
  });
}

/**
 * Start the reader's local thread, "A private review note.", on line 3 of `src/reviews.ts`.
 *
 * The server classifies the PR's diff first, as it does when the reader opens it.
 */
async function startThread(biff: Biff): Promise<string> {
  await biff.api.pr.review.query({ pr });
  await expect
    .poll(async () => (await biff.api.review.reconciliation.query({ review: pr })).state)
    .toBe("ready");
  const discussion = await biff.api.review.createThread.mutate({
    review: pr,
    path: "src/reviews.ts",
    line: 3,
    side: "RIGHT",
    commitId: head,
    baseCommitId: base,
    body: "A private review note.",
    submissionId: crypto.randomUUID(),
  });
  return discussion.threads[0]!.id;
}

/**
 * Publish the local thread, then have alice reply to it on GitHub, and wait until Biff imports it.
 *
 * Publishing gives the root its GitHub ID, which alice's reply names as `inReplyTo`. Returns the
 * reply's GitHub ID.
 */
async function aliceReplies(biff: Biff, threadId: string): Promise<number> {
  const published = await biff.api.review.publishThread.mutate({ review: pr, threadId });
  const root = published.threads[0]!.messages[0]!.published!.id;
  const reply = await biff.fakes.comments.create.mutate({
    alias,
    author: "alice",
    body: "Zero is fine here.",
    inReplyTo: root,
  });
  await biff.api.pr.conversation.query({ pr, refresh: true });
  await expect
    .poll(
      async () =>
        (await biff.api.review.discussion.query({ review: pr })).threads[0]!.messages.length,
    )
    .toBe(2);
  return reply.id;
}

/** Background failures report in Activity, which keeps its entries in the DOM while the panel is closed. */
function activityFailure(page: Page, text: string) {
  return page
    .locator(".activity-panel .activity-failure")
    .filter({ hasText: text })
    .first()
    .waitFor({ state: "attached" });
}

/** Retry the failed operation from Activity, where background failures offer their Retry action. */
async function retryInActivity(page: Page) {
  await page
    .getByRole("button", { name: /Activity: .*attention/ })
    .first()
    .click();
  await page
    .getByRole("dialog", { name: "Activity" })
    .getByRole("button", { name: "Retry", exact: true })
    .click();
}
