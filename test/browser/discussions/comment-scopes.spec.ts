import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { filesFromPatch } from "../../fakes/FakeWorkingCopyProvider";
import type { CommentInput } from "../../support/testRouter";
import { activity } from "../fixtures/activity";
import { holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Comment scopes", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("a GitHub thread can be resolved from its comment dialog", async ({ page, biff }) => {
    // Given an unresolved GitHub thread
    await createPullRequest(biff);
    await comment(biff, { body: "Please fix this.", ...onReviews });
    await page.goto("/pr/example/project/12");
    await commentBadge(page).click();

    // When the reader resolves it
    await page.getByRole("button", { name: "Resolve thread", exact: true }).click();

    // Then the refreshed thread offers to reopen it
    await expect(page.getByRole("button", { name: "Reopen thread", exact: true })).toBeEnabled();
  });

  test("a GitHub thread can be reopened from Review comments", async ({ page, biff }) => {
    // Given a resolved GitHub thread
    await createPullRequest(biff);
    const root = await comment(biff, { body: "Please fix this.", ...onReviews });
    await biff.fakes.threads.update.mutate({ alias, root, resolved: true });
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();

    // When the reader reopens it
    await page.locator(".file-comment-thread").first().click();
    await page.getByRole("button", { name: "Unresolve thread", exact: true }).click();

    // Then the panel offers to resolve the open thread
    await expect(page.getByRole("button", { name: "Resolve thread", exact: true })).toBeEnabled();
  });

  test("a failed GitHub resolution leaves the thread open", async ({ page, biff }) => {
    // Given an open thread whose mutation will fail
    await createPullRequest(biff);
    await comment(biff, { body: "Please fix this.", ...onReviews });
    await biff.fakes.githubFailures.create.mutate({
      method: "setThreadResolved",
      message: "GitHub rejected resolution",
    });
    await page.goto("/pr/example/project/12");
    await commentBadge(page).click();

    // When resolving it fails
    await page.getByRole("button", { name: "Resolve thread", exact: true }).click();
    await activityFailure(page);

    // Then the action still reflects an open thread and permits retry
    await expect(page.getByRole("button", { name: "Resolve thread", exact: true })).toBeEnabled();
  });

  test("opening a review comment shows its file and line in the shared browser", async ({
    page,
    biff,
  }) => {
    // Given a comment in a different file from the initially selected diff
    await createPullRequest(biff);
    await comment(biff, { body: "Should drafts be nullable?", ...onSchema });
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();

    // When the comment text is clicked
    await page
      .locator(".file-comment-thread")
      .filter({ hasText: "Should drafts be nullable?" })
      .click();

    // Then the embedded thread identifies the commented GraphQL field
    await expect(page.locator(".comment-detail .comment-location")).toHaveText(
      "schema/review.graphql:L6",
    );
  });

  test("clicking a discussion reply opens its parent thread", async ({ page, biff }) => {
    // Given a thread and a reply in another file
    await createPullRequest(biff);
    const root = await comment(biff, { body: "Should drafts be nullable?", ...onSchema });
    await comment(biff, { body: "No, a boolean is correct.", inReplyTo: root });
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();

    // When the reply is clicked
    await page
      .locator(".file-comment-thread")
      .filter({ hasText: "No, a boolean is correct." })
      .click();

    // Then the thread dialog includes its original comment
    await expect(
      page.locator(".comment-detail").getByText("Should drafts be nullable?", { exact: true }),
    ).toBeVisible();
  });

  test("Escape closes discussion while its review composer has focus", async ({ page, biff }) => {
    // Given the discussion panel with the always-mounted settings popovers hidden
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Review summary", { exact: true }).fill("Keep this draft");
    // When Escape is pressed in the composer
    await page.keyboard.press("Escape");
    // Then the discussion panel closes
    await expect(page.getByRole("dialog", { name: "PR overview" })).toBeHidden();
  });

  test("file comments defaults to the selected file, including its outdated threads", async ({
    page,
    biff,
  }) => {
    // Given comments on two files and an outdated thread on the selected file
    await createPullRequest(biff);
    await comment(biff, { body: "Another file's comment.", ...onReviews });
    await comment(biff, { body: "Selected file's comment.", ...onSchema });
    await comment(biff, {
      body: "Selected file's outdated comment.",
      path: "schema/review.graphql",
      originalLine: 2,
    });
    await page.goto("/pr/example/project/12/f/review.graphql");

    // When opening comments from the selected file's toolbar
    await page.getByRole("button", { name: "Comments (2/3)", exact: true }).click();

    // Then only that file's current and outdated discussion is shown
    await expect(page.locator(".file-comment-thread .markdown-text")).toHaveText([
      "Selected file's comment.",
      "Selected file's outdated comment.",
    ]);
  });

  test("review-wide comments counts unresolved threads rather than replies", async ({
    page,
    biff,
  }) => {
    // Given two comments in one thread and another file's discussion
    await createPullRequest(biff);
    const root = await comment(biff, { body: "Root comment.", ...onReviews });
    await comment(biff, { body: "A reply.", inReplyTo: root });
    await comment(biff, { body: "Another file's comment.", ...onSchema });
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Comments (1/2)", exact: true }).click();

    // When switching the modal to the entire review
    await page.getByRole("button", { name: "Entire review (2)", exact: true }).click();

    // Then each unresolved thread counts once, regardless of its replies
    await expect(page.locator(".file-comments-count")).toHaveText("2 threads · 2 unresolved");
  });

  test("review-wide comments labels files and retains discussions outside the patch", async ({
    page,
    biff,
  }) => {
    // Given discussion on the selected file, another changed file, and a missing file
    await createPullRequest(biff);
    await comment(biff, { body: "First file.", ...onReviews });
    await comment(biff, { body: "Selected file.", ...onSchema });
    await comment(biff, { body: "Missing file.", path: "deleted.ts", originalLine: 1 });
    await page.goto("/pr/example/project/12/f/review.graphql");
    await page.getByRole("button", { name: "Comments (1/3)", exact: true }).click();

    // When switching the modal to the entire review
    await page.getByRole("button", { name: "Entire review (3)", exact: true }).click();

    // Then each thread identifies its file and line, with the selected file first and orphaned files retained
    await expect(page.locator(".file-comment-path")).toHaveText([
      "schema/review.graphql:L6",
      "src/reviews.ts:L3",
      "deleted.ts:L1",
    ]);
  });

  test("comments can switch back to only this file", async ({ page, biff }) => {
    // Given the modal showing comments from the whole review
    await openTwoFileComments(page, biff);
    await page.getByRole("button", { name: "Comments (1/2)", exact: true }).click();
    await page.getByRole("button", { name: "Entire review (2)", exact: true }).click();

    // When the reader restores the file-local scope
    await page.getByRole("button", { name: "This file (1)", exact: true }).click();

    // Then the other file's discussion is no longer listed
    await expect(page.locator(".file-comment-thread .markdown-text")).toHaveText(["This file."]);
  });

  test("reopening comments defaults back to this file", async ({ page, biff }) => {
    // Given a modal previously switched to the whole review
    await openTwoFileComments(page, biff);
    await page.getByRole("button", { name: "Comments (1/2)", exact: true }).click();
    await page.getByRole("button", { name: "Entire review (2)", exact: true }).click();
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();

    // When the reader reopens it with the keyboard shortcut
    await page.keyboard.press("C");

    // Then the file-local scope is selected again
    await expect(page.getByRole("button", { name: "This file (1)", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("a file without comments does not show another file's discussion by default", async ({
    page,
    biff,
  }) => {
    // Given a comment only on a different file
    await createPullRequest(biff);
    await comment(biff, { body: "Another file's comment.", ...onReviews });
    await page.goto("/pr/example/project/12/f/settings.json");

    // When opening the selected file's empty comment list
    await page.getByRole("button", { name: "Comments (0/1)", exact: true }).click();

    // Then the modal explains that this file has no comments
    await expect(page.getByText("No comments on this file.", { exact: true })).toBeVisible();
  });

  test("review-wide comments preserves reply drafts when returning to its list", async ({
    page,
    biff,
  }) => {
    // Given a reply draft in another file's thread opened from the review-wide list
    await openTwoFileComments(page, biff);
    await page.getByRole("button", { name: "Comments (1/2)", exact: true }).click();
    await page.getByRole("button", { name: "Entire review (2)", exact: true }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Another file." }).click();
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Keep this unsent reply.");

    // When returning to the list and reopening that thread
    await page.keyboard.press("Escape");
    await page.locator(".file-comment-thread").filter({ hasText: "Another file." }).click();

    // Then both the review-wide list and its draft survive the round trip
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveValue(
      "Keep this unsent reply.",
    );
  });

  test("l switches file comments to the entire review", async ({ page, biff }) => {
    // Given file-local comments with another file's discussion available
    await openTwoFileComments(page, biff);
    await page.getByRole("button", { name: "Comments (1/2)", exact: true }).click();

    // When the reader moves right between scopes
    await page.keyboard.press("l");

    // Then both files' comments are listed
    await expect(page.locator(".file-comment-thread .markdown-text")).toHaveText([
      "This file.",
      "Another file.",
    ]);
  });

  test("h switches review-wide comments back to this file", async ({ page, biff }) => {
    // Given comments showing the entire review
    await openTwoFileComments(page, biff);
    await page.getByRole("button", { name: "Comments (1/2)", exact: true }).click();
    await page.keyboard.press("l");

    // When the reader moves left between scopes
    await page.keyboard.press("h");

    // Then only the selected file's comments remain
    await expect(page.locator(".file-comment-thread .markdown-text")).toHaveText(["This file."]);
  });

  test("l h l keeps switching comment scopes when this file has no comments", async ({
    page,
    biff,
  }) => {
    // Given a selected file without comments and discussion on another file
    await createPullRequest(biff);
    await comment(biff, { body: "Another file's comment.", ...onReviews });
    await page.goto("/pr/example/project/12/f/settings.json");
    await page.getByRole("button", { name: "Comments (0/1)", exact: true }).click();

    // When switching to the review, back to the empty file, and to the review again
    await page.keyboard.press("l");
    await page.locator(".file-comment-thread").waitFor();
    await page.keyboard.press("h");
    await page.getByText("No comments on this file.", { exact: true }).waitFor();
    await page.keyboard.press("l");

    // Then the second rightward switch still reaches the review's discussion
    await expect(page.locator(".file-comment-thread .markdown-text")).toHaveText([
      "Another file's comment.",
    ]);
  });

  test("comment scope buttons count each unresolved thread once", async ({ page, biff }) => {
    // Given a two-comment thread on this file and one comment on another file
    await createPullRequest(biff);
    const root = await comment(biff, { body: "Root comment.", ...onReviews });
    await comment(biff, { body: "A reply.", inReplyTo: root });
    await comment(biff, { body: "Another file.", ...onSchema });
    await page.goto("/pr/example/project/12");

    // When opening the comments modal
    await page.getByRole("button", { name: "Comments (1/2)", exact: true }).click();

    // Then both scope labels expose unresolved thread totals without counting replies again
    await expect(
      page.getByRole("group", { name: "Comment scope", exact: true }).getByRole("button"),
    ).toHaveText(["This file (1)", "Entire review (2)"]);
  });

  test("the comments toolbar shows this file's count against the whole review", async ({
    page,
    biff,
  }) => {
    // Given two threads and a reply on one file, and one thread on a second file
    await createPullRequest(biff);
    const root = await comment(biff, { body: "Root comment.", ...onReviews });
    await comment(biff, { body: "A reply.", inReplyTo: root });
    await comment(biff, { body: "Another file.", ...onSchema });
    await comment(biff, { body: "Another thread.", ...onReviews });
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Comments (2/3)", exact: true }).waitFor();

    // When navigating to the second file
    await page.keyboard.press("l");

    // Then the file count changes while the review total stays the same
    await expect(page.getByRole("button", { name: /^Comments \(/ })).toHaveAccessibleName(
      "Comments (1/3)",
    );
  });

  test("comment scope counts exclude resolved threads in both files", async ({ page, biff }) => {
    // Given open and resolved threads on this file and another file
    await createPullRequest(biff);
    await comment(biff, { body: "Open here.", ...onReviews });
    const resolvedHere = await comment(biff, { body: "Resolved here.", ...onReviews });
    await comment(biff, { body: "Open elsewhere.", ...onSchema });
    const resolvedElsewhere = await comment(biff, {
      body: "Resolved elsewhere.",
      path: "schema/review.graphql",
      line: 7,
    });
    for (const root of [resolvedHere, resolvedElsewhere])
      await biff.fakes.threads.update.mutate({ alias, root, resolved: true });
    await page.goto("/pr/example/project/12");

    // When opening the file's comments
    await page.getByRole("button", { name: "Comments (1/2)", exact: true }).click();

    // Then each scope counts only its unresolved threads
    await expect(
      page.getByRole("group", { name: "Comment scope", exact: true }).getByRole("button"),
    ).toHaveText(["This file (1)", "Entire review (2)"]);
  });

  test("the comments toolbar excludes resolved threads and replies", async ({ page, biff }) => {
    // Given a resolved thread with a reply and an unresolved thread on this file
    await createPullRequest(biff);
    const resolved = await comment(biff, { body: "Resolved root.", ...onReviews });
    await biff.fakes.threads.update.mutate({ alias, root: resolved, resolved: true });
    await comment(biff, { body: "Resolved reply.", inReplyTo: resolved });
    await comment(biff, { body: "Open here.", ...onReviews });
    // And another unresolved thread on a different file
    await comment(biff, { body: "Open elsewhere.", ...onSchema });

    // When the review opens
    await page.goto("/pr/example/project/12");

    // Then the toolbar counts only the two unresolved threads
    await expect(page.getByRole("button", { name: /^Comments \(/ })).toHaveAccessibleName(
      "Comments (1/2)",
    );
  });

  test("resolving a thread updates toolbar counts before its save finishes", async ({
    page,
    biff,
  }) => {
    // Given a resolvable thread and another file's unresolved thread
    await openTwoFileComments(page, biff, "Resolve me.");
    // And the resolution request is held
    const held = await holdRequests(page, "pr.resolveThread");
    await page.getByRole("button", { name: "Comments (1/2)", exact: true }).click();

    // When resolving the selected thread and closing the modal before acknowledgement
    await page.keyboard.press("r");
    await activity(page, "Activity: Saving (1)").waitFor();
    await page.getByRole("button", { name: "Close file comments", exact: true }).click();

    // Then the toolbar immediately reflects the remaining unresolved thread
    await expect(page.getByRole("button", { name: /^Comments \(/ })).toHaveAccessibleName(
      "Comments (0/1)",
    );
    await held.waitForHeld(1);
    await held.release();
  });

  test("a failed resolution restores unresolved counts", async ({ page, biff }) => {
    // Given an unresolved thread whose resolution will fail
    await createPullRequest(biff);
    await comment(biff, { body: "Keep me open.", ...onReviews });
    await biff.fakes.githubFailures.create.mutate({
      method: "setThreadResolved",
      message: "Could not resolve thread.",
    });
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Comments (1/1)", exact: true }).click();

    // When the server rejects the optimistic resolution
    await page.keyboard.press("r");
    await activityFailure(page);

    // Then both scope counts return to the last acknowledged unresolved state
    await expect(
      page.getByRole("group", { name: "Comment scope", exact: true }).getByRole("button"),
    ).toHaveText(["This file (1)", "Entire review (1)"]);
  });
});

const alias = "example/project/12";

/** `demo.diff`, whose files are `src/reviews.ts`, `schema/review.graphql` and `settings.json`. */
const demoPatch = readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8");

/** Line 3 of `src/reviews.ts`, the PR's first file, where `PAGE_SIZE` changes. */
const onReviews = { path: "src/reviews.ts", line: 3 };

/** Line 6 of `schema/review.graphql`, the PR's second file, which adds `isDraft`. */
const onSchema = { path: "schema/review.graphql", line: 6 };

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

/** Add the reader's own comment to PR 12 on GitHub, and return its ID. */
async function comment(biff: Biff, fields: Omit<CommentInput, "alias">): Promise<number> {
  return (await biff.fakes.comments.create.mutate({ alias, author: "reviewer", ...fields })).id;
}

/**
 * Open my PR 12 with a thread on each of its first two files. The first thread's text is `body`,
 * which is `This file.` by default.
 */
async function openTwoFileComments(page: Page, biff: Biff, body = "This file."): Promise<void> {
  await createPullRequest(biff);
  await comment(biff, { body, ...onReviews });
  await comment(biff, { body: "Another file.", ...onSchema });
  await page.goto("/pr/example/project/12");
}

/** Locate the line's count regardless of whether its messages have been read. */
function commentBadge(page: Page) {
  return page.getByRole("button", { name: /^\d+ (unread )?comments? on line 3$/ });
}

/** Background failures report in Activity, which keeps its entries in the DOM while the panel is closed. */
function activityFailure(page: Page) {
  return page.locator(".activity-panel .activity-failure").first().waitFor({ state: "attached" });
}
