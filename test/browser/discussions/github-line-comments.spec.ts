import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { withoutPublicationMarker } from "../../../src/server/github/githubClient";
import { filesFromPatch } from "../../fakes/FakeWorkingCopyProvider";
import type { CommentInput } from "../../support/testRouter";
import { expect, test, type Biff } from "../support/server";

test.describe("GitHub line comments", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("opening an inline thread does not reflow the code", async ({ page, biff }) => {
    // Given a published thread with a reply on the first added line
    await createPullRequest(biff);
    const root = await comment(biff, { body: "Please explain this constant before merging." });
    await comment(biff, { body: "Here is the explanation.", inReplyTo: root });
    await page.goto("/pr/example/project/12");
    const line = page.locator('[data-content] > [data-line="3"][data-line-type="change-addition"]');
    await line.waitFor();
    const before = await line.boundingBox();

    // When the short author preview is opened
    await commentBadge(page).click();
    await page.getByRole("dialog", { name: "Comment thread", exact: true }).waitFor();
    await page.getByText("Here is the explanation.", { exact: true }).waitFor();

    // Then the code line retains exactly the same position and size
    // Comment-read updates can replace Pierre's rows after the dialog appears.
    // Reacquire the same source line and wait for its layout, not keyboard focus.
    await expect.poll(() => line.boundingBox()).toEqual(before);
  });

  test("Save as Comment publishes a new line thread immediately", async ({ page, biff }) => {
    // Given the full PR diff
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");

    // When a new thread is saved as a comment
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Publish this now.");
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // Then GitHub has the comment at the current head and exact line coordinate
    await expect
      .poll(() => lineComments(biff))
      .toEqual([
        {
          commitId: head,
          comment: { path: "src/reviews.ts", line: 3, side: "RIGHT", body: "Publish this now." },
        },
      ]);
  });

  test("an inline thread reply is posted to its root comment", async ({ page, biff }) => {
    // Given an existing inline thread
    await createPullRequest(biff);
    const root = await comment(biff, { body: "Please explain this constant." });
    await page.goto("/pr/example/project/12");

    // When the reader replies in the floating overlay
    await commentBadge(page).click();
    await page.getByLabel("Thread reply", { exact: true }).fill("Here is why.");
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // Then the reply targets the existing root rather than creating a new thread
    await expect.poll(() => replies(biff)).toEqual([{ body: "Here is why.", replyTo: root }]);
  });

  test("a rejected comment keeps its text for when the line reopens", async ({ page, biff }) => {
    // Given GitHub rejects the next line comment
    await createPullRequest(biff);
    await biff.fakes.githubFailures.create.mutate({
      method: "postInlineComment",
      message: "GitHub rejected this line comment",
    });
    await page.goto("/pr/example/project/12");

    // When immediate publication fails
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Keep my explanation.");
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await activityFailure(page, "GitHub rejected this line comment");
    // And the reader reopens the line's comment
    await commentBadge(page).click();

    // Then the composer still holds the text, and Activity can retry it
    await expect(page.getByLabel("Inline comment", { exact: true })).toHaveValue(
      "Keep my explanation.",
    );
  });

  test("saved review comments survive reload without publishing", async ({ page, biff }) => {
    // Given a new comment in the line overlay
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Save for the review.");

    // When the reader saves it as a review comment and reloads
    await page.getByRole("button", { name: "Save as Review Comment", exact: true }).click();
    await page.reload();
    await commentBadge(page).click();

    // Then the local review comment is available for editing
    await expect(page.getByLabel("Inline comment", { exact: true })).toHaveValue(
      "Save for the review.",
    );
  });

  test("Escape closes the overlay without losing unsaved text", async ({ page, biff }) => {
    // Given an unsaved line comment
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Still composing.");

    // When the reader dismisses and reopens the composer
    await page.keyboard.press("Escape");
    await composeComment(page);

    // Then the unsaved text is retained
    await expect(page.getByLabel("Inline comment", { exact: true })).toHaveValue(
      "Still composing.",
    );
  });

  test("multiple threads on one line can each receive a reply", async ({ page, biff }) => {
    // Given two separate root comments at the same coordinate
    await createPullRequest(biff);
    await comment(biff, { body: "First thread." });
    const second = await comment(biff, { body: "Second thread." });
    await page.goto("/pr/example/project/12");

    // When the second thread is selected at the gutter and answered
    await page.getByRole("button", { name: "2 threads on line 3", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Choose comment thread" })
      .getByRole("button")
      .filter({ hasText: "Second thread." })
      .click();
    await page.getByLabel("Thread reply", { exact: true }).fill("Answer for the second thread.");
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // Then the reply targets the selected root comment
    await expect
      .poll(() => replies(biff))
      .toEqual([{ body: "Answer for the second thread.", replyTo: second }]);
  });

  test("edited review comments reopen with their saved text", async ({ page, biff }) => {
    // Given a saved inline review comment
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Initial draft.");
    await page.getByRole("button", { name: "Save as Review Comment", exact: true }).click();

    // When the draft is edited, saved, and opened again
    await commentBadge(page).click();
    await page.getByLabel("Inline comment", { exact: true }).fill("Revised draft.");
    await page.getByRole("button", { name: "Save as Review Comment", exact: true }).click();
    await commentBadge(page).click();

    // Then the overlay shows the revised saved comment
    await expect(page.getByLabel("Inline comment", { exact: true })).toHaveValue("Revised draft.");
  });

  test("c opens a composer on the keyboard-focused line", async ({ page, biff }) => {
    // Given the reader navigated down from the first changed line
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("j");

    // When c opens the overlay and the reader saves a comment
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment", { exact: true }).fill("On the next line.");
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // Then the comment belongs to the focused line, not the initial hunk line
    await expect
      .poll(() => lineComments(biff))
      .toEqual([
        {
          commitId: head,
          comment: { path: "src/reviews.ts", line: 4, side: "RIGHT", body: "On the next line." },
        },
      ]);
  });

  test("c opens an existing thread on the focused line", async ({ page, biff }) => {
    // Given a published comment on the initial focused line
    await createPullRequest(biff);
    await comment(biff, { body: "Please explain this constant." });
    await page.goto("/pr/example/project/12");
    await commentBadge(page).waitFor();

    // When the reader presses c
    await page.keyboard.press("c");

    // Then the existing thread opens with its comment selected for keyboard reading
    await expect(
      page
        .locator(".comment-message[data-selected]")
        .filter({ hasText: "Please explain this constant." }),
    ).toBeFocused();
  });

  test("inline mention suggestions support keyboard selection and continued typing", async ({
    page,
    biff,
  }) => {
    // Given a new inline comment on a PR
    await createPullRequest(biff);
    // And GitHub suggests albert, then alice, because the server sorts users by login
    await createUsers(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);

    // When the reader selects the second repository user with the keyboard
    const composer = page.getByLabel("Inline comment", { exact: true });
    await composer.fill("Please ask @al");
    await page.getByRole("option", { name: "@alice Alice Reviewer", exact: true }).waitFor();
    await composer.press("ArrowDown");
    await composer.press("Enter");
    await composer.pressSequentially("to check.");
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // Then the published comment contains the selected GitHub username
    await expect
      .poll(() => lineComments(biff))
      .toEqual([
        {
          commitId: head,
          comment: {
            path: "src/reviews.ts",
            line: 3,
            side: "RIGHT",
            body: "Please ask @alice to check.",
          },
        },
      ]);
  });

  test("discussion comments accept mention suggestions by mouse", async ({ page, biff }) => {
    // Given the PR discussion composer
    await createPullRequest(biff);
    await createUsers(biff);
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.getByRole("button", { name: "New PR comment", exact: true }).click();

    // When a suggested repository user is clicked and the comment is posted
    await page.getByLabel("Discussion comment", { exact: true }).fill("Thanks @ali");
    await page.getByRole("option", { name: "@alice Alice Reviewer", exact: true }).click();
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();

    // Then the general comment contains the literal GitHub mention
    await expect.poll(() => replies(biff)).toEqual([{ body: "Thanks @alice " }]);
  });

  test("thread replies support repository-user mentions", async ({ page, biff }) => {
    // Given an existing inline thread
    await createPullRequest(biff);
    await createUsers(biff);
    const root = await comment(biff, { body: "Who can check this?" });
    await page.goto("/pr/example/project/12");
    await commentBadge(page).click();

    // When a reply mentions a repository user
    await page.getByLabel("Thread reply", { exact: true }).fill("Ask @ali");
    await page.getByRole("option", { name: "@alice Alice Reviewer", exact: true }).click();
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // Then the mention is sent as part of the existing thread reply
    await expect.poll(() => replies(biff)).toEqual([{ body: "Ask @alice ", replyTo: root }]);
  });

  test("Escape dismisses mention suggestions without closing the comment overlay", async ({
    page,
    biff,
  }) => {
    // Given an inline composer showing repository-user suggestions
    await createPullRequest(biff);
    await createUsers(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    const composer = page.getByLabel("Inline comment", { exact: true });
    await composer.fill("Ask @ali");
    await page.getByRole("option", { name: "@alice Alice Reviewer", exact: true }).waitFor();

    // When suggestions are dismissed and typing continues
    await composer.press("Escape");
    await composer.pressSequentially("ce manually");

    // Then the composer remains open with the unmodified typed text
    await expect(composer).toHaveValue("Ask @alice manually");
  });

  test("a failed mention lookup does not prevent composing a comment", async ({ page, biff }) => {
    // Given GitHub rejects repository-user lookup
    await createPullRequest(biff);
    await biff.fakes.githubFailures.create.mutate({
      method: "mentionableUsers",
      message: "GitHub unavailable",
    });
    await page.goto("/pr/example/project/12");
    await composeComment(page);

    // When a mention search fails and the reader dismisses suggestions
    const composer = page.getByLabel("Inline comment", { exact: true });
    await composer.fill("Please check @alice");
    await activityFailure(page, "GitHub unavailable");
    await composer.press("Escape");

    // Then the comment body remains available for manual editing or publication
    await expect(composer).toHaveValue("Please check @alice");
  });

  test("a published inline comment can be edited in its thread", async ({ page, biff }) => {
    // Given a published inline comment
    await createPullRequest(biff);
    await comment(biff, { body: "Original comment." });
    await page.goto("/pr/example/project/12");
    await commentBadge(page).click();

    // When its author edits by typing immediately after clicking Edit
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText("Edited comment.");
    await page.getByRole("button", { name: "Save changes", exact: true }).click();

    // Then the refreshed thread shows the saved body
    await expect(
      page.getByRole("dialog").getByText("Edited comment.", { exact: true }),
    ).toBeVisible();
  });

  test("deleting a published inline comment removes it from the diff", async ({ page, biff }) => {
    // Given a published inline comment
    await createPullRequest(biff);
    await comment(biff, { body: "Remove this comment." });
    await page.goto("/pr/example/project/12");
    await commentBadge(page).click();

    // When its author deletes it
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // Then the deleted thread no longer has a diff marker
    await expect(commentBadge(page)).toHaveCount(0);
  });

  test("a rejected comment edit retains the unsaved text for retry", async ({ page, biff }) => {
    // Given an inline comment whose update will fail
    await createPullRequest(biff);
    await comment(biff, { body: "Original comment." });
    await biff.fakes.githubFailures.create.mutate({
      method: "editOwnComment",
      message: "GitHub rejected this comment change",
    });
    await page.goto("/pr/example/project/12");
    await commentBadge(page).click();

    // When an edit is rejected by GitHub
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page
      .getByRole("textbox", { name: "Edit comment", exact: true })
      .fill("Keep this unsaved edit.");
    await page.getByRole("button", { name: "Save changes", exact: true }).click();
    await activityFailure(page);

    // Then the editor retains the user's text
    await expect(page.getByRole("textbox", { name: "Edit comment", exact: true })).toHaveValue(
      "Keep this unsaved edit.",
    );
  });
});

const alias = "example/project/12";

/** PR 12's head, where the fake GitHub records new line comments. */
const head = "a".repeat(40);

/** `demo.diff`, whose files are `src/reviews.ts`, `schema/review.graphql` and `settings.json`. */
const demoPatch = readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8");

/** Open my PR 12, "Improve the viewer", whose one commit is `demo.diff`. */
async function createPullRequest(biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "Improve the viewer",
    author: "reviewer",
    head,
    files: filesFromPatch(demoPatch),
    patch: demoPatch,
  });
}

/** Let GitHub suggest alice and albert when the reader types `@al` in PR 12's comments. */
async function createUsers(biff: Biff): Promise<void> {
  await biff.fakes.users.create.mutate({
    repo: "example/project",
    login: "alice",
    name: "Alice Reviewer",
  });
  await biff.fakes.users.create.mutate({
    repo: "example/project",
    login: "albert",
    name: "Albert Reviewer",
  });
}

/**
 * Add the reader's own comment to PR 12 on GitHub, and return its ID.
 *
 * A root comment goes on line 3 of `src/reviews.ts`, where `PAGE_SIZE` changes, unless `fields`
 * says otherwise. A reply has no file or line of its own; it joins its root's thread.
 */
async function comment(biff: Biff, fields: Omit<CommentInput, "alias">): Promise<number> {
  const line = fields.inReplyTo === undefined ? { path: "src/reviews.ts", line: 3 } : {};
  return (
    await biff.fakes.comments.create.mutate({ alias, author: "reviewer", ...line, ...fields })
  ).id;
}

/** The new line comments the reader posted to PR 12, without Biff's hidden receipt markers. */
async function lineComments(biff: Biff) {
  const github = await biff.fakes.pullRequests.read.query({ alias });
  return github.published.inline
    .filter((entry) => entry.in_reply_to_id === undefined)
    .map((entry) => ({
      commitId: entry.commit_id,
      comment: {
        path: entry.path,
        line: entry.line,
        side: entry.side,
        body: withoutPublicationMarker(entry.body),
      },
    }));
}

/** The general comments and thread replies the reader posted to PR 12, without receipt markers. */
async function replies(biff: Biff) {
  const github = await biff.fakes.pullRequests.read.query({ alias });
  return [
    ...github.published.comments,
    ...github.published.inline.filter((entry) => entry.in_reply_to_id !== undefined),
  ].map((entry) => ({
    body: withoutPublicationMarker(entry.body),
    ...(entry.in_reply_to_id === undefined ? {} : { replyTo: entry.in_reply_to_id }),
  }));
}

/** Select the demo's added line before invoking the comment shortcut. */
async function composeComment(page: Page): Promise<void> {
  await page.locator('[data-content] > [data-line-index="3,2"]').click();
  await page.keyboard.press("c");
}

/** Locate the line's count regardless of whether its messages have been read. */
function commentBadge(page: Page) {
  return page.getByRole("button", { name: /^\d+ (unread )?comments? on line 3$/ });
}

/** Background failures report in Activity, which keeps its entries in the DOM while the panel is closed. */
function activityFailure(page: Page, text?: string) {
  const failures = page.locator(".activity-panel .activity-failure");
  return (text ? failures.filter({ hasText: text }) : failures)
    .first()
    .waitFor({ state: "attached" });
}
