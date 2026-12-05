import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import type { Conversation, DiscussionComment } from "../../../src/shared/types";
import { cachedRead, fakeApi, prReviewFixture } from "../fixtures/fakeApi";
import { activity } from "../fixtures/activity";

test.describe("GitHub comment publication", () => {
  let browser: Browser;
  let page: Page;
  let held: ReturnType<typeof Promise.withResolvers<void>>;
  let fail: boolean;
  let includePublished: boolean;
  let published: DiscussionComment[];
  let attempts: { id?: string; body: unknown }[];
  const head = "a".repeat(40);

  test.beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    });
  });
  test.afterAll(async () => {
    await browser.close();
  });
  test.afterEach(async () => {
    held.resolve();
    await page.close();
  });
  test.beforeEach(async () => {
    held = Promise.withResolvers<void>();
    fail = false;
    includePublished = false;
    published = [];
    attempts = [];
    const conversation: Conversation = {
      viewer: "me",
      comments: [],
      reviews: [],
      inline: [
        {
          id: 1,
          body: "Existing thread",
          user: { login: "alice" },
          html_url: "",
          path: "file.ts",
          line: 2,
          side: "RIGHT",
          reviewThread: { id: "T1", resolved: false, canResolve: true, canReopen: true },
        },
      ],
    };
    page = await browser.newPage({ baseURL: "http://127.0.0.1:5173", reducedMotion: "reduce" });
    await page.route("**/api/**", (route) => route.fulfill({ json: [] }));
    await fakeApi(page, {
      "pr.review": () =>
        prReviewFixture({
          pr: {
            title: "Optimistic publication",
            user: { login: "author" },
            head: { sha: head, ref: "feature" },
            base: { sha: "b".repeat(40), ref: "main" },
          },
          commit: "all",
          commits: [],
          patch:
            "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n context\n",
        }),
      "pr.conversation": () =>
        cachedRead({
          ...conversation,
          comments: includePublished
            ? published.filter((comment) => !comment.path && !comment.in_reply_to_id)
            : [],
          inline: [
            ...conversation.inline,
            ...(includePublished
              ? published.filter((comment) => comment.path || comment.in_reply_to_id)
              : []),
          ],
        }),
      "pr.postComment": (input) =>
        publish(
          input.submissionId,
          { body: input.body, replyTo: input.replyTo },
          { body: input.body, in_reply_to_id: input.replyTo },
        ),
      // The published comment gets GitHub's numeric ID, replacing the draft's string ID.
      "pr.postInlineComment": (input) =>
        publish(
          input.submissionId,
          { commitId: input.commitId, comment: input.comment },
          { ...input.comment, id: undefined },
        ),
    });

    /** Record each attempt, wait for the test to release GitHub, then publish or fail. */
    async function publish(
      id: string | undefined,
      body: unknown,
      fields: Partial<DiscussionComment>,
    ): Promise<DiscussionComment> {
      attempts.push({ id, body });
      await held.promise;
      if (fail) throw new Error("GitHub unavailable");
      const comment: DiscussionComment = {
        ...fields,
        body: fields.body ?? "",
        id: 99 + published.length,
        user: { login: "me" },
        html_url: "https://github.com/example/repo/pull/1#comment-99",
      };
      published.push(comment);
      return comment;
    }
    await page.goto("/pr/example/repo/1");
    await page.locator("[data-biff-focused]").waitFor();
  });

  test("Retry publishes the retained immutable text with the same submission ID", async () => {
    // Given a failed reply retained in the list
    await submitReply(page);
    fail = true;
    held.resolve();
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    // When publication becomes available and the user retries
    fail = false;
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await activity(page, "Activity: Saved").waitFor();
    // Then the exact append intent was retried
    expect(attempts).toEqual([
      { id: expect.any(String), body: { body: "Immediate reply", replyTo: 1 } },
      attempts[0],
    ]);
  });

  test("a later cached copy replaces the optimistic receipt without duplication", async () => {
    // Given an inline comment acknowledged while the cache still omits it
    await submitInline(page);
    held.resolve();
    await activity(page, "Activity: Saved").waitFor();
    // When the cache catches up and the reader remounts the review
    includePublished = true;
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page.getByRole("link", { name: "Working Copies", exact: true }).click();
    await page.goBack();
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    // Then exactly one preview contains the published text
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Immediate inline comment" }),
    ).toHaveCount(1);
  });

  test("failed publication can retry from the comment browser's own Activity indicator", async () => {
    // Given a failed reply in the still-open review comments browser
    await submitReply(page);
    fail = true;
    held.resolve();
    const dialog = page.getByRole("dialog", { name: "Review comments", exact: true });
    await dialog.getByRole("button", { name: /Activity: .*attention/ }).click();
    // When the user retries without dismissing the browser
    fail = false;
    await dialog.getByRole("button", { name: "Retry", exact: true }).click();
    // Then the same open browser receives the successful acknowledgement
    await expect(
      dialog.getByRole("button", { name: "Activity: Saved", exact: true }),
    ).toBeVisible();
  });

  test("a new inline comment's composer keeps its text while GitHub holds it", async () => {
    // Given a new inline comment submitted while GitHub holds the request
    await submitInline(page);

    // When the reader looks at the composer
    const composer = page.getByRole("combobox", { name: "Inline comment", exact: true });

    // Then it is still open with the submitted text
    await expect(composer).toHaveValue("Immediate inline comment");
  });

  test("an accepted inline comment shows in file comments", async () => {
    // Given the next conversation read includes accepted comments, as the server's does
    includePublished = true;
    // And a new inline comment that GitHub accepts
    await submitInline(page);
    held.resolve();
    await page.getByRole("combobox", { name: "Inline comment", exact: true }).waitFor({
      state: "hidden",
    });

    // When file comments opens
    await page.getByRole("button", { name: /^Comments \(/ }).click();

    // Then the comment is listed once
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Immediate inline comment" }),
    ).toHaveCount(1);
  });

  test("an accepted general PR comment shows in the conversation list", async () => {
    // Given the next conversation read includes accepted comments, as the server's does
    includePublished = true;
    // And a PR-wide comment waiting on GitHub
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.getByRole("button", { name: "New PR comment", exact: true }).click();
    await page
      .getByRole("combobox", { name: "Discussion comment", exact: true })
      .fill("Immediate PR comment");
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();

    // When GitHub accepts it
    held.resolve();

    // Then the comment is in the conversation list
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Immediate PR comment" }),
    ).toBeVisible();
  });

  test("an accepted reply follows the existing root in its thread", async () => {
    // Given the next conversation read includes accepted comments, as the server's does
    includePublished = true;
    // And a reply that GitHub accepts
    await submitReply(page);
    held.resolve();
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

  test("a failed reply keeps its text in the open composer", async () => {
    // Given a reply waiting on GitHub
    await submitReply(page);

    // When GitHub rejects it
    fail = true;
    held.resolve();
    await activity(page, /Activity: .*attention/).waitFor();

    // Then the composer still holds the reply
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveValue(
      "Immediate reply",
    );
  });
});

/** Submit on the first changed line, which has no existing thread. */
async function submitInline(page: Page) {
  await page.keyboard.press("c");
  await page
    .getByRole("combobox", { name: "Inline comment", exact: true })
    .fill("Immediate inline comment");
  await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
}

/** Submit an immutable reply from the shared review-wide browser. */
async function submitReply(page: Page) {
  await page.getByRole("button", { name: "Review comments", exact: true }).click();
  await page.locator(".file-comment-thread").filter({ hasText: "Existing thread" }).click();
  await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("Immediate reply");
  await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
}
