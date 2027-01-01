import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { withoutPublicationMarker } from "../../../src/server/github/publicationMarkers";
import { filesFromPatch } from "../../fakes/FakeWorkingCopyProvider";
import type { CommentInput } from "../../support/testRouter";
import { expect, test, type Biff } from "../support/server";
import { holdRequests, holdResponses, recordRequests } from "../support/requests";

test.describe("GitHub line comments", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("adding the first comment to a file keeps the code in the same column", async ({
    page,
    biff,
  }) => {
    // Given a file without comments
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    const line = page.locator('[data-content] > [data-line-index="3,2"]');
    await line.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const left = await line.evaluate((row) => row.getBoundingClientRect().left);

    // When the first comment badge appears in the gutter
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Check the page size.");
    await page.getByRole("button", { name: "Add to Review" }).click();
    await commentBadge(page).waitFor();

    // Then the code still starts at the same horizontal position
    expect(await line.evaluate((row) => row.getBoundingClientRect().left)).toEqual(left);
  });

  test("comment badges keep the same width for one or more threads", async ({ page, biff }) => {
    // Given one thread on line 3
    await createPullRequest(biff);
    await comment(biff, { body: "Check the page size." });
    // And two threads on line 8
    await comment(biff, { line: 8, body: "Check the filter." });
    await comment(biff, { line: 8, body: "Include drafts?" });
    // When the reader opens the diff
    await page.goto("/pr/example/project/12");
    const shared = page.getByRole("button", { name: "2 threads on line 8", exact: true });
    await shared.waitFor();
    await page.evaluate(() => document.fonts.ready);
    // Then the badge with a chevron is as wide as the badge without one
    const width = await commentBadge(page).evaluate((badge) => badge.getBoundingClientRect().width);
    expect(await shared.evaluate((badge) => badge.getBoundingClientRect().width)).toEqual(width);
  });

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

  test("Post to GitHub publishes a new line thread immediately", async ({ page, biff }) => {
    // Given the full PR diff
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");

    // When the reader posts a new comment
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Publish this now.");
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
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
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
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
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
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
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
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
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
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
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();

    // When the draft is edited, saved, and opened again
    await commentBadge(page).click();
    await page.getByLabel("Inline comment", { exact: true }).fill("Revised draft.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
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
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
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
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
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
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();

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
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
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

  test("the PR composer offers only Ask AI, Post to GitHub, and Add to Review", async ({
    page,
    biff,
  }) => {
    // Given a PR with no comments
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    // When the reader starts a comment
    await composeComment(page);
    // Then the three actions appear in order
    await expect(page.locator(".comment-actions button")).toHaveText([
      "Ask AI",
      "Post to GitHub",
      "Add to Review",
    ]);
  });

  test("a lost GitHub response leaves no second draft after reload", async ({ page, biff }) => {
    // Given GitHub accepted a line comment but the browser lost the response
    await createPullRequest(biff);
    const lost = await holdResponses(page, "pr.postInlineComment");
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Check the page size.");
    // And the pending-review refresh cannot retire Retry before the browser sees the failure
    const refresh = await holdRequests(page, "pr.pendingReview");
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await lost.answered;
    await lost.lose("Response lost");
    await activityFailure(page, "Response lost");
    await refresh.release();
    // When the reader starts a second comment on the same line in the mobile reader
    await page.goto("/mobile/pr/example/project/12");
    await page.locator('[data-content] > [data-line-index="3,2"]').click();
    // Then Biff leaves the new comment empty
    await expect(page.getByLabel("Inline comment")).toHaveValue("");
  });

  test("editing a comment in one tab preserves drafts on other lines", async ({ page, biff }) => {
    // Given two tabs with drafts on different lines
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Check the page size.");
    // And the second tab has a question about the filter
    const other = await page.context().newPage();
    await other.goto(page.url());
    const filter = other.locator(
      '[data-content] > [data-line="8"][data-line-type="change-addition"]',
    );
    await filter.click();
    await other.keyboard.press("c");
    await other.getByLabel("Inline comment").fill("Why filter here?");
    // When the first tab changes its draft and the second tab reloads
    await page.getByLabel("Inline comment").fill("Increase the page size.");
    await other.reload();
    await filter.click();
    await other.keyboard.press("c");
    // Then the second tab still has its question
    await expect(other.getByLabel("Inline comment")).toHaveValue("Why filter here?");
  });

  test("posting the same draft from two tabs creates one GitHub comment", async ({
    page,
    biff,
  }) => {
    // Given both tabs have the same draft open
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Check the page size.");
    // And the second tab restores the draft before the first tab posts
    const other = await page.context().newPage();
    await other.goto(page.url());
    await composeComment(other);
    // When both tabs post without changing the text
    for (const tab of [page, other]) {
      const response = tab.waitForResponse(/\/pr\.postInlineComment$/);
      await tab.getByRole("button", { name: "Post to GitHub" }).click();
      await (await response).finished();
    }
    // Then GitHub has one copy
    expect(await lineComments(biff)).toHaveLength(1);
  });

  test("reposting an edited review comment reuses its submission ID", async ({ page, biff }) => {
    // Given the reader edits a saved comment
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Initial draft.");
    await page.getByRole("button", { name: "Add to Review" }).click();
    await commentBadge(page).click();
    await page.getByLabel("Inline comment").fill("Edited draft.");
    // And the first post fails without a receipt
    const attempts = recordRequests(page, "pr.postInlineComment");
    const failure = await biff.fakes.githubFailures.create.mutate({
      method: "postInlineComment",
      message: "Missing receipt",
    });
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await activityFailure(page, "Missing receipt");
    await biff.fakes.githubFailures.delete.mutate(failure);
    // When the reader reloads and posts the saved edit again
    await page.reload();
    await commentBadge(page).click();
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await page.locator('[data-biff-comment-preview][data-thread-type="github"]').waitFor();
    // Then GitHub can recognize both attempts as the same submission
    expect(attempts.map((entry) => entry.submissionId)).toEqual([
      attempts[0].comment.id,
      attempts[0].comment.id,
    ]);
  });

  test("an older reply draft posts once when the reader retries after reload", async ({
    page,
    biff,
  }) => {
    // Given a reply from a release that stored only its text
    await createPullRequest(biff);
    const root = await comment(biff, { body: "Why this size?" });
    await page.goto("/pr/example/project/12");
    await page.evaluate((id) => {
      localStorage.setItem(
        "biff:discussion:example/project/12",
        JSON.stringify({
          bodies: { [id]: { body: "It fits on one page." } },
        }),
      );
    }, root);
    // And the browser loses the response after GitHub accepts the reply
    const lost = await holdResponses(page, "pr.postComment");
    await commentBadge(page).click();
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await lost.answered;
    await lost.lose("Response lost");
    await activityFailure(page, "Response lost");
    // When the reader reloads and retries the reply
    await page.reload();
    await commentBadge(page).click();
    const response = page.waitForResponse(/\/pr\.postComment$/);
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await (await response).finished();
    // Then GitHub has one reply
    expect(await replies(biff)).toHaveLength(1);
  });

  test("posting an edit from a second tab preserves both versions on GitHub", async ({
    page,
    biff,
  }) => {
    // Given both tabs open the same saved comment
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Original comment.");
    const saved = page.waitForResponse(/\/pr\.savePendingReview$/);
    await page.getByRole("button", { name: "Add to Review" }).click();
    await saved;
    await commentBadge(page).click();
    const other = await page.context().newPage();
    await other.goto(page.url());
    await commentBadge(other).click();
    // And the second tab has an edit and a delayed refresh
    await other.getByLabel("Inline comment").fill("My edit.");
    const refresh = await holdRequests(other, "pr.pendingReview");
    // When the first tab posts the original and the second posts the edit
    for (const tab of [page, other]) {
      const response = tab.waitForResponse(/\/pr\.postInlineComment$/);
      await tab.getByRole("button", { name: "Post to GitHub" }).click();
      if (tab === other) await refresh.release();
      await (await response).finished();
    }
    // Then GitHub keeps the two distinct comments
    expect((await lineComments(biff)).map((entry) => entry.comment.body)).toEqual([
      "Original comment.",
      "My edit.",
    ]);
  });

  test("saving another line leaves the storage warning on the unsaved draft", async ({
    page,
    biff,
  }) => {
    // Given browser storage rejects only the first discussion draft
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await rejectNextDraft(page);
    await page.getByLabel("Inline comment").fill("Check this limit.");
    await page.getByText(/Draft retained in this tab/).waitFor();
    await page.keyboard.press("Escape");
    // And the browser accepts the next draft on another line
    await page
      .locator('[data-content] > [data-line="8"][data-line-type="change-addition"]')
      .click();
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment").fill("Why filter here?");
    await page.keyboard.press("Escape");
    // When the reader reopens the first draft
    await composeComment(page);
    // Then Biff still warns that reloading would lose it
    await expect(page.getByText(/Draft retained in this tab/)).toBeVisible();
  });

  test("a failed draft write does not bring back earlier text after posting", async ({
    page,
    biff,
  }) => {
    // Given the browser stores the first version
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Check this");
    // And storage rejects the last edit
    await rejectNextDraft(page);
    await page.getByLabel("Inline comment").fill("Check this limit.");
    await page.getByText(/Draft retained in this tab/).waitFor();
    // When GitHub accepts the full comment and the reader reopens the line on mobile
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await page.locator('[data-biff-comment-preview][data-thread-type="github"]').waitFor();
    await page.goto("/mobile/pr/example/project/12");
    await page.locator('[data-content] > [data-line-index="3,2"]').click();
    // Then the composer has no leftover text
    await expect(page.getByLabel("Inline comment")).toHaveValue("");
  });

  test("the comment shortcut reopens a draft when a thread appears on the old side", async ({
    page,
    biff,
  }) => {
    // Given an unsent draft on an unchanged line
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    const line = page.locator('[data-content] > [data-line="5"]');
    await line.click();
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment").fill("Clarify this description.");
    // And a reviewer comments on the old side of the same row
    await comment(biff, { body: "Why this description?", line: 5, side: "LEFT" });
    await biff.api.pr.conversation.query({
      pr: { repo: "example/project", number: 12 },
      refresh: true,
    });
    await page.reload();
    await line.locator("[data-biff-comment-preview]").waitFor();
    // When the reader presses c on that row
    await line.click({ position: { x: 10, y: 5 } });
    await page.keyboard.press("c");
    // Then the line draft is still accessible
    await expect(page.getByLabel("Inline comment")).toHaveValue("Clarify this description.");
  });

  test("posting a correction retires Retry for the rejected comment", async ({ page, biff }) => {
    // Given GitHub rejected the first version
    await createPullRequest(biff);
    const failure = await biff.fakes.githubFailures.create.mutate({
      method: "postInlineComment",
      message: "Rejected original",
    });
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("The wrong limit.");
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await activityFailure(page, "Rejected original");
    // And the reader corrects the pending comment
    await biff.fakes.githubFailures.delete.mutate(failure);
    await commentBadge(page).click();
    await page.getByLabel("Inline comment").fill("The right limit.");
    // When GitHub accepts the correction
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await page.locator('[data-biff-comment-preview][data-thread-type="github"]').waitFor();
    // Then Activity no longer offers to publish the original
    await expect(
      page.locator(".activity-failure").filter({ hasText: "Rejected original" }),
    ).toHaveCount(0);
  });

  test("Add to Review withdraws Retry even when the reader keeps the rejected wording", async ({
    page,
    biff,
  }) => {
    // Given GitHub rejected an immediate post
    await createPullRequest(biff);
    await biff.fakes.githubFailures.create.mutate({
      method: "postInlineComment",
      message: "Rejected post",
    });
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Check the limit.");
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await activityFailure(page, "Rejected post");
    // When the reader saves the same comment for the review
    await commentBadge(page).click();
    await page.getByRole("button", { name: "Add to Review" }).click();
    // Then Activity can no longer post it separately
    await expect(
      page.locator(".activity-failure").filter({ hasText: "Rejected post" }),
    ).toHaveCount(0);
  });

  test("closing an empty edit restores the saved pending comment", async ({ page, biff }) => {
    // Given a saved review comment
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Check the limit.");
    await page.getByRole("button", { name: "Add to Review" }).click();
    // When the reader clears the editor and closes it without deleting the comment
    await commentBadge(page).click();
    await page.getByLabel("Inline comment").clear();
    await page.keyboard.press("Escape");
    await commentBadge(page).click();
    // Then the editor shows what the review will publish
    await expect(page.getByLabel("Inline comment")).toHaveValue("Check the limit.");
  });

  test("the comment shortcut can resume a private question on an occupied row", async ({
    page,
    biff,
  }) => {
    // Given the reader leaves a private question unsent
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByRole("button", { name: "Ask AI" }).click();
    await page.getByLabel("AI question").fill("Why 50?");
    // And a GitHub conversation appears on the same line
    await comment(biff, { body: "Check the size." });
    await biff.api.pr.conversation.query({
      pr: { repo: "example/project", number: 12 },
      refresh: true,
    });
    await page.reload();
    await commentBadge(page).waitFor();
    // When the reader starts a comment from the code
    await page
      .locator('[data-content] > [data-line-index="3,2"]')
      .click({ position: { x: 10, y: 5 } });
    await page.keyboard.press("c");
    await page.getByRole("button", { name: "Ask AI" }).click();
    // Then the private composer restores the question
    await expect(page.getByLabel("AI question")).toHaveValue("Why 50?");
  });

  test("an overview edit cannot reuse the receipt for a different post", async ({ page, biff }) => {
    // Given the first tab has saved a comment and its post is still in transit
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("First version.");
    const post = await holdRequests(page, "pr.postInlineComment");
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await post.waitForHeld(1);
    // And a second tab edits that pending comment through the overview
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.locator(".pr-title-button").click();
    const saved = other.waitForResponse(/\/pr\.savePendingReview$/);
    await other.getByLabel("Pending comment 1").fill("Second version.");
    await saved;
    await other.keyboard.press("Escape");
    await commentBadge(other).click();
    // When the first post finishes and the second tab posts its edit
    const refresh = await holdRequests(other, "pr.pendingReview");
    await post.release();
    const response = other.waitForResponse(/\/pr\.postInlineComment$/);
    await other.getByRole("button", { name: "Post to GitHub" }).click();
    await refresh.release();
    await (await response).finished();
    // Then GitHub has both versions
    expect((await lineComments(biff)).map((entry) => entry.comment.body)).toEqual([
      "First version.",
      "Second version.",
    ]);
  });

  test("sending a private question preserves another tab's newer question", async ({
    page,
    biff,
  }) => {
    // Given one tab has a private question ready
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByRole("button", { name: "Ask AI" }).click();
    await page.getByLabel("AI question").fill("First question?");
    // And another tab edits the private draft
    const other = await page.context().newPage();
    await other.goto(page.url());
    await composeComment(other);
    await other.getByRole("button", { name: "Ask AI" }).click();
    await other.getByLabel("AI question").fill("Second question?");
    // When the first tab sends and the second reloads
    await page.getByRole("button", { name: "Ask AI" }).click();
    await page.getByText("Claude's answer", { exact: true }).waitFor();
    await other.goto("/mobile/pr/example/project/12");
    await other.locator('[data-content] > [data-line-index="3,2"]').click();
    await other.getByRole("button", { name: "Ask AI" }).click();
    // Then the second tab still has its private text
    await expect(other.getByLabel("AI question")).toHaveValue("Second question?");
  });

  test("a submitted private question clears the earlier text after a storage failure", async ({
    page,
    biff,
  }) => {
    // Given the browser only saved the start of a question
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByRole("button", { name: "Ask AI" }).click();
    await page.getByLabel("AI question").fill("Explain");
    await rejectNextDraft(page);
    await page.getByLabel("AI question").fill("Explain this limit?");
    await page.getByRole("alert").filter({ hasText: /draft/i }).waitFor();
    // When the reader submits it and reopens the line on mobile
    await page.getByRole("button", { name: "Ask AI" }).click();
    await page.getByText("Claude's answer", { exact: true }).waitFor();
    await page.goto("/mobile/pr/example/project/12");
    await page.locator('[data-content] > [data-line-index="3,2"]').click();
    await page.getByRole("button", { name: "Ask AI" }).click();
    // Then the earlier text stays cleared
    await expect(page.getByLabel("AI question")).toHaveValue("");
  });

  test("submitting a review retires Retry for its failed immediate post", async ({
    page,
    biff,
  }) => {
    // Given a failed immediate post in the pending review
    await createPullRequest(biff);
    await biff.fakes.githubFailures.create.mutate({
      method: "postInlineComment",
      message: "Rejected post",
    });
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Check this limit.");
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await activityFailure(page, "Rejected post");
    // When the reader publishes it in a review
    await page.locator(".pr-title-button").click();
    const submitted = page.waitForResponse(/\/pr\.submitReview$/);
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    await (await submitted).finished();
    // Then Activity no longer offers Retry for the published comment
    await expect(
      page.locator(".activity-failure").filter({ hasText: "Rejected post" }),
    ).toHaveCount(0);
  });

  test("the overview excludes a comment still posting to GitHub", async ({ page, biff }) => {
    // Given GitHub has not answered an immediate post
    await createPullRequest(biff);
    const hold = await biff.fakes.githubHolds.create.mutate({ method: "postInlineComment" });
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Post once.");
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    // When the reader opens the overview
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Pending comment 1").waitFor();
    // Then the review cannot send the same comment a second time
    await expect(page.getByRole("button", { name: "Comment", exact: true })).toBeDisabled();
    await biff.fakes.githubHolds.delete.mutate(hold);
  });

  test("a late rejection cannot offer Retry for words replaced in the overview", async ({
    page,
    biff,
  }) => {
    // Given an immediate post is still in flight
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Old wording.");
    const held = await holdRequests(page, "pr.postInlineComment");
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await held.waitForHeld(1);
    // And the reader replaces the wording
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Pending comment 1").fill("Updated wording.");
    await page.keyboard.press("Escape");
    // When the old request fails and the new wording has saved
    const saved = page.waitForResponse(/\/pr\.savePendingReview$/);
    await held.fail("Rejected old wording");
    await (await saved).finished();
    // Then Activity cannot submit the obsolete version
    await expect(
      page.locator(".activity-failure").filter({ hasText: "Rejected old wording" }),
    ).toHaveCount(0);
  });

  test("an edit saved from a stale tab is recoverable after the original posts", async ({
    page,
    biff,
  }) => {
    // Given both tabs are editing the same pending comment
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Original.");
    const saved = page.waitForResponse(/\/pr\.savePendingReview$/);
    await page.getByRole("button", { name: "Add to Review" }).click();
    await saved;
    await commentBadge(page).click();
    const other = await page.context().newPage();
    await other.goto(page.url());
    await commentBadge(other).click();
    await other.getByLabel("Inline comment").fill("Later edit.");
    // And the second tab does not yet know that the original was published
    const refresh = await holdRequests(other, "pr.pendingReview");
    const posted = page.waitForResponse(/\/pr\.postInlineComment$/);
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await (await posted).finished();
    // When the second tab adds the edit to the review and reloads
    const edited = other.waitForResponse(/\/pr\.savePendingReview$/);
    await other.getByRole("button", { name: "Add to Review" }).click();
    await (await edited).finished();
    await refresh.release();
    await other.reload();
    // Then the reader can recover the unsaved wording
    await other.getByRole("button", { name: "Unsent edit · src/reviews.ts:3" }).click();
    await expect(other.getByLabel("Inline comment")).toHaveValue("Later edit.");
  });

  test("a failed browser copy keeps the line draft until the server saves it", async ({
    page,
    biff,
  }) => {
    // Given the line draft fits in storage but the larger pending review does not
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Keep these words.");
    await page.evaluate(() => {
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("biff:review-current:"))
          throw new DOMException("Storage full", "QuotaExceededError");
        return save.call(this, key, value);
      };
    });
    // And the server has not received the pending review
    const save = await holdRequests(page, "pr.savePendingReview");
    await page.getByRole("button", { name: "Add to Review" }).click();
    await save.waitForHeld(1);
    // When the page reloads before the server saves
    await page.reload();
    await composeComment(page);
    // Then the line editor still has the draft
    await expect(page.getByLabel("Inline comment")).toHaveValue("Keep these words.");
  });

  test("refreshing after another tab corrects a rejected post retires Retry", async ({
    page,
    biff,
  }) => {
    // Given GitHub rejected a post in the first tab
    await createPullRequest(biff);
    await biff.fakes.githubFailures.create.mutate({
      method: "postInlineComment",
      message: "Rejected original",
    });
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Original.");
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await activityFailure(page, "Rejected original");
    // And a second tab saves a correction
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.locator(".pr-title-button").click();
    const saved = other.waitForResponse(/\/pr\.savePendingReview$/);
    await other.getByLabel("Pending comment 1").fill("Corrected.");
    await (await saved).finished();
    // When the first tab learns of the correction
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByRole("button", { name: /Open comments on line 3: .*Corrected/ }).waitFor();
    // Then Retry cannot publish the original
    await expect(
      page.locator(".activity-failure").filter({ hasText: "Rejected original" }),
    ).toHaveCount(0);
  });

  test("Activity omits Retry when a post fails after a correction from another tab", async ({
    page,
    biff,
  }) => {
    // Given the original post is still in transit
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Original.");
    const held = await holdRequests(page, "pr.postInlineComment");
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await held.waitForHeld(1);
    const post = page.locator(".activity-entry").filter({ hasText: "Comment src/reviews.ts:3" });
    await post.waitFor({ state: "attached" });
    // And the first tab has already loaded a correction from another tab
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.locator(".pr-title-button").click();
    const saved = other.waitForResponse(/\/pr\.savePendingReview$/);
    await other.getByLabel("Pending comment 1").fill("Corrected.");
    await (await saved).finished();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByRole("button", { name: /Open comments on line 3: .*Corrected/ }).waitFor();
    // And Activity removes the original entry before the request fails
    await post.waitFor({ state: "detached" });
    // When the first post fails
    const failed = page.waitForResponse(/\/pr\.postInlineComment$/);
    await held.fail("Rejected original");
    await (await failed).finished();
    await page.getByRole("button", { name: /^Activity:/ }).click();
    await page.getByRole("dialog", { name: "Activity" }).waitFor();
    // Then Activity still has no entry for the original post
    await expect(post).toHaveCount(0);
  });

  test("a late success leaves Retry available for a failed correction", async ({ page, biff }) => {
    // Given a post is still in transit
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Original.");
    const original = await holdRequests(
      page,
      "pr.postInlineComment",
      (input) => input.comment.body === "Original.",
    );
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await original.waitForHeld(1);
    // And another tab saved a correction that GitHub then rejected
    const pr = { repo: "example/project", number: 12 };
    const saved = await biff.api.pr.pendingReview.query({ pr });
    await biff.api.pr.savePendingReview.mutate({
      pr,
      ...saved,
      version: Date.now(),
      comments: [{ ...saved.comments[0], body: "Corrected." }],
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByRole("button", { name: /Open comments on line 3: .*Corrected/ }).click();
    const correction = await holdRequests(page, "pr.postInlineComment");
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await correction.waitForHeld(1);
    await correction.fail("Rejected correction");
    await activityFailure(page, "Rejected correction");
    // When the original succeeds and the reader retries the correction
    await original.release();
    await page.locator('[data-biff-comment-preview][data-thread-type="github"]').waitFor();
    await page.locator(".activity-slot[data-activity-state=error] button.activity-toggle").click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    // Then both versions reach GitHub once
    await expect
      .poll(async () => (await lineComments(biff)).map((entry) => entry.comment.body))
      .toEqual(["Original.", "Corrected."]);
  });

  test("a recovered edit reuses its publication receipt after a lost response", async ({
    page,
    biff,
  }) => {
    // Given two tabs opened the same saved comment
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Original.");
    const saved = page.waitForResponse(/\/pr\.savePendingReview$/);
    await page.getByRole("button", { name: "Add to Review" }).click();
    await (await saved).finished();
    await commentBadge(page).click();
    const other = await page.context().newPage();
    await other.goto(page.url());
    await commentBadge(other).click();
    await other.getByLabel("Inline comment").fill("Edit.");
    // And the second tab posted the edit without seeing the first tab publish the original
    const refresh = await holdRequests(other, "pr.pendingReview");
    const posted = page.waitForResponse(/\/pr\.postInlineComment$/);
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await (await posted).finished();
    const lost = await holdResponses(other, "pr.postInlineComment");
    await other.getByRole("button", { name: "Post to GitHub" }).click();
    await refresh.release();
    await lost.answered;
    await lost.lose("Response lost");
    // When the reader reopens the unsent edit and posts it again
    await other.reload();
    await other.getByRole("button", { name: "Unsent edit · src/reviews.ts:3" }).click();
    const retry = other.waitForResponse(/\/pr\.postInlineComment$/);
    await other.getByRole("button", { name: "Post to GitHub" }).click();
    await (await retry).finished();
    // Then GitHub holds one copy of each version
    expect((await lineComments(biff)).map((entry) => entry.comment.body)).toEqual([
      "Original.",
      "Edit.",
    ]);
  });

  test("a late rejection cannot offer Retry for a comment deleted in another tab", async ({
    page,
    biff,
  }) => {
    // Given an immediate post is still in transit
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Original.");
    const held = await holdRequests(page, "pr.postInlineComment");
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await held.waitForHeld(1);
    // And the reader removed the comment in another tab
    const pr = { repo: "example/project", number: 12 };
    await biff.api.pr.savePendingReview.mutate({
      pr,
      commitId: head,
      version: Date.now(),
      body: "",
      comments: [],
    });
    await page.locator(".pr-title-button").click();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByLabel("Pending comment 1").waitFor({ state: "detached" });
    await page.keyboard.press("Escape");
    // When the original post fails
    await held.fail("Rejected deleted post");
    await commentBadge(page).waitFor({ state: "detached" });
    // Then the deleted comment cannot be retried
    await expect(
      page.locator(".activity-failure").filter({ hasText: "Rejected deleted post" }),
    ).toHaveCount(0);
  });

  test("restoring an edit as a new comment requires confirmation after the original posts", async ({
    page,
    biff,
  }) => {
    // Given the reader has an unsent edit to a draft that GitHub has already accepted
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Original.");
    const posted = await holdResponses(page, "pr.postInlineComment");
    const conversation = await holdResponses(page, "pr.conversation");
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await posted.answered;
    await commentBadge(page).click();
    await page.getByLabel("Inline comment").fill("Later edit.");
    await page.keyboard.press("Escape");
    await posted.release();
    await conversation.release();
    await page.getByRole("button", { name: "Unsent edit · src/reviews.ts:3" }).click();
    // When the reader cancels adding a separate comment after checking GitHub
    page.once("dialog", (dialog) => dialog.dismiss());
    await page.getByRole("button", { name: "Add to Review" }).click();
    // Then the recovered wording remains in the editor
    await expect(page.getByLabel("Inline comment")).toHaveValue("Later edit.");
  });

  test("a rejected post from a recovered edit can be retried", async ({ page, biff }) => {
    // Given GitHub rejected a recovered edit
    const failure = await rejectRecoveredEdit(page, biff);
    // When GitHub recovers and the reader retries from Activity
    await biff.fakes.githubFailures.delete.mutate(failure);
    await page.locator(".activity-slot[data-activity-state=error] button.activity-toggle").click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    // Then GitHub receives the recovered wording once
    await expect
      .poll(async () => (await lineComments(biff)).map((entry) => entry.comment.body))
      .toEqual(["Recovered."]);
  });

  test("adding a recovered edit to the review retires its rejected post", async ({
    page,
    biff,
  }) => {
    // Given GitHub rejected a recovered edit
    await rejectRecoveredEdit(page, biff);
    // When the reader chooses to publish that edit with the review
    await page.getByRole("button", { name: "Unsent edit · src/reviews.ts:3" }).click();
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Add to Review" }).click();
    await commentBadge(page).waitFor();
    // Then Activity cannot send the same wording as an immediate post
    await expect(
      page.locator(".activity-failure").filter({ hasText: "Rejected edit" }),
    ).toHaveCount(0);
  });

  /** Leave a rejected immediate post whose original comment is no longer pending. */
  async function rejectRecoveredEdit(page: Page, biff: Biff) {
    // Given the original pending comment was removed while its edit was unsent
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Original.");
    const saved = page.waitForResponse(/\/pr\.savePendingReview$/);
    await page.getByRole("button", { name: "Add to Review" }).click();
    await (await saved).finished();
    await commentBadge(page).click();
    await page.getByLabel("Inline comment").fill("Recovered.");
    await page.keyboard.press("Escape");
    await page.locator(".pr-title-button").click();
    const removed = page.waitForResponse(/\/pr\.savePendingReview$/);
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await (await removed).finished();
    await page.keyboard.press("Escape");
    // And GitHub rejects the recovered edit
    const failure = await biff.fakes.githubFailures.create.mutate({
      method: "postInlineComment",
      message: "Rejected edit",
    });
    await page.getByRole("button", { name: "Unsent edit · src/reviews.ts:3" }).click();
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await activityFailure(page, "Rejected edit");
    return failure;
  }
});

/** Fail one browser write without interfering with other preferences or the pending review. */
async function rejectNextDraft(page: Page): Promise<void> {
  await page.evaluate(() => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (!key.startsWith("biff:discussion:") && !key.startsWith("biff-local-comment:"))
        return save.call(this, key, value);
      Storage.prototype.setItem = save;
      throw new DOMException("Storage full", "QuotaExceededError");
    };
  });
}

const alias = "example/project/12";

/** PR 12's head, where the fake GitHub records new line comments. */
const head = "a".repeat(40);

/** `demo.diff`, whose files are `src/reviews.ts`, `src/schema/review.graphql` and `src/settings.json`. */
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
