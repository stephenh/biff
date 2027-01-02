import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { filesFromPatch, type FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { failRequests, holdRequests, holdResponses } from "../support/requests";
import { expect, test, type Biff } from "../support/server";
import { syncPullRequest } from "../support/pullRequests";

test.describe("Pending reviews", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("an empty old draft follows the current PR head after reload", async ({ page, biff }) => {
    // Given an empty draft persisted against an older PR head
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await saveLegacyDraft(page, "");

    // When the reader reloads and composes a review comment
    await page.reload();
    await composeComment(page);
    await page
      .getByLabel("Inline comment", { exact: true })
      .fill("Review this on the current head.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // Then the saved comment is anchored to the current head
    await expect
      .poll(() => pendingComments(biff))
      .toMatchObject([
        {
          path: "src/reviews.ts",
          line: 3,
          side: "RIGHT",
          body: "Review this on the current head.",
          commitId: head,
        },
      ]);
  });

  test("a nonempty old draft does not block new comments on the current head", async ({
    page,
    biff,
  }) => {
    // Given an unsent review belonging to an older head
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await saveLegacyDraft(page, "Preserve this review");

    // When the reader reloads and adds another review comment
    await page.reload();
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Another note.");

    // Then current-head comments can be saved independently of the older draft
    await expect(page.getByRole("button", { name: "Add to Review", exact: true })).toBeEnabled();
  });

  test("replying to a published comment does not show an unrelated stale draft warning", async ({
    page,
    biff,
  }) => {
    // Given a published thread and a separate unsent review on an older head
    await createPullRequest(biff);
    await biff.fakes.comments.create.mutate({
      alias,
      author: "reviewer",
      body: "Please explain this constant.",
      path: "src/reviews.ts",
      line: 3,
    });
    await page.goto("/pr/example/project/12");
    await saveLegacyDraft(page, "Preserve this review");

    // When the reader reloads and opens the published thread
    await page.reload();
    await page.getByRole("button", { name: /^\d+ (unread )?comments? on line 3$/ }).click();
    await page.getByRole("dialog").waitFor();

    // Then the independent reply has no stale-draft warning
    await expect(page.getByRole("dialog").getByRole("alert")).toHaveCount(0);
  });

  test("the PR review summary survives switching between heads without restoring stale text", async ({
    page,
    biff,
  }) => {
    // Given a summary saved on the first head
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Review summary", { exact: true }).fill("First head's draft.");
    await expect.poll(() => savedSummary(biff)).toBe("First head's draft.");
    // And an independent summary on a newer head
    await push(biff, "c".repeat(40), demoPatch);
    await page.reload();
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Review summary", { exact: true }).fill("Second head's draft.");
    await expect.poll(() => savedSummary(biff)).toBe("Second head's draft.");

    // When a force-push returns the PR to the first head
    await push(biff, head, demoPatch);
    await page.reload();
    await page.locator(".pr-title-button").click();

    // Then the PR-wide draft retains its latest edit rather than reverting to an older head's text
    await expect(page.getByLabel("Review summary", { exact: true })).toHaveValue(
      "Second head's draft.",
    );
  });

  test("submitted per-head drafts do not resurrect an older legacy copy", async ({
    page,
    biff,
  }) => {
    // Given a legacy draft and a newer empty record after that head's review was submitted
    await createPullRequest(biff);
    await page.goto("/prs");
    await page.evaluate((commitId) => {
      localStorage.setItem(
        "biff:review:/api/github/pr/example/project/12",
        JSON.stringify({ commitId, body: "Already submitted.", comments: [] }),
      );
      localStorage.setItem(
        `biff:review:/api/github/pr/example/project/12:${commitId}`,
        JSON.stringify({ commitId, body: "", comments: [] }),
      );
    }, previous);

    // When opening the current review
    await page.goto("/pr/example/project/12");
    await page.locator(".pr-title-button").click();

    // Then the submitted legacy text is not offered as an unsent earlier draft
    await expect(page.locator(".older-review-drafts")).toHaveCount(0);
  });

  test("background publication removes its original head's draft after navigating to a newer head", async ({
    page,
    biff,
  }) => {
    // Given a saved review comment on the first head
    await createPullRequest(biff);
    await syncInbox(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page
      .getByLabel("Inline comment", { exact: true })
      .fill("Publish this first-head comment.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await expect.poll(async () => (await pendingComments(biff)).length).toBe(1);
    // And GitHub accepts the publication, but its answer reaches the browser late
    const held = await holdResponses(page, "pr.postInlineComment");

    // When publishing, closing the composer, navigating away, and returning on a new head
    await page.getByRole("button", { name: /^\d+ (unread )?comments? on line 3$/ }).click();
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await held.answered;
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page
      .getByRole("navigation", { name: "Main navigation", exact: true })
      .getByRole("link", { name: "My PRs", exact: true })
      .click();
    await push(biff, "c".repeat(40), demoPatch);
    await page.getByRole("link", { name: "Improve the viewer", exact: true }).click();
    await page.locator("[data-biff-focused]").waitFor();
    await held.release();

    // Then the acknowledged comment is removed from the original head's persisted draft
    await expect.poll(() => pendingComments(biff)).toEqual([]);
  });

  test("a failed publication keeps the saved per-head review comment for retry", async ({
    page,
    biff,
  }) => {
    // Given a saved current-head review comment that GitHub will reject
    await createPullRequest(biff);
    await biff.fakes.githubFailures.create.mutate({
      method: "postInlineComment",
      message: "GitHub rejected this line comment",
    });
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Keep this saved comment.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // When immediate publication fails
    await page.getByRole("button", { name: /^\d+ (unread )?comments? on line 3$/ }).click();
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await page
      .locator(".activity-panel .activity-failure")
      .filter({ hasText: "GitHub rejected this line comment" })
      .first()
      .waitFor({ state: "attached" });

    // Then the persisted pending review still contains the unpublished comment
    expect(await pendingComments(biff)).toMatchObject([
      { path: "src/reviews.ts", line: 3, side: "RIGHT", body: "Keep this saved comment." },
    ]);
  });

  test("review-comment saves do not block navigation while their durable write is held", async ({
    page,
    biff,
  }) => {
    // Given a loaded PR and a held draft save
    await createPullRequest(biff);
    await syncInbox(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    const held = await holdRequests(page, "pr.savePendingReview");

    // When saving and navigating away before the request completes
    await page.getByLabel("Inline comment", { exact: true }).fill("A durable background comment.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await held.waitForHeld(1);
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page
      .getByRole("navigation", { name: "Main navigation", exact: true })
      .getByRole("link", { name: "My PRs", exact: true })
      .click();
    await held.release();
    await page.getByRole("link", { name: "Improve the viewer", exact: true }).click();
    await page.locator(".pr-title-button").click();

    // Then the saved comment is retained across the unmount
    await expect(page.getByLabel("Pending comment 1", { exact: true })).toHaveValue(
      "A durable background comment.",
    );
  });

  test("review comments follow unchanged hunks into a new head and line coordinate", async ({
    page,
    biff,
  }) => {
    // Given a saved comment on the original hunk
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Follow this edit.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await expect.poll(async () => (await pendingComments(biff)).length).toBe(1);
    // And a push puts 10 unrelated lines above the edit, on both sides of the diff
    await pushWithHeader(biff);

    // When reopening the updated PR
    await page.reload();
    await page.locator(".pr-title-button").click();

    // Then the comment is included at its new line rather than stranded on the previous commit
    await expect(page.locator(".pending-comment .card-actions > span")).toHaveText([
      "src/reviews.ts:13 · RIGHT",
    ]);
  });

  test("a changed-hunk comment stays visible until explicitly re-anchored", async ({
    page,
    biff,
  }) => {
    // Given a saved comment whose edit was replaced on a newer head
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page
      .getByLabel("Inline comment", { exact: true })
      .fill("Keep this when the code changes.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await expect.poll(async () => (await pendingComments(biff)).length).toBe(1);
    await push(biff, "d".repeat(40), replacedPatch);
    await page.reload();
    await page.locator(".pr-title-button").click();
    await page
      .getByText("src/reviews.ts:3 · RIGHT · Needs a new location", { exact: true })
      .waitFor();

    // When explicitly selecting the replacement hunk as its location
    await page.getByRole("button", { name: "Choose new line", exact: true }).click();
    await composeComment(page);
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await page.locator(".pr-title-button").click();

    // Then the original text is included once at its explicitly chosen location
    await expect(page.getByLabel("Pending comment 1", { exact: true })).toHaveValue(
      "Keep this when the code changes.",
    );
  });

  test("matched pending comments have no manual placement control", async ({ page, biff }) => {
    // Given a saved comment attached to the current hunk
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Already on the right line.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();

    // When opening the review overview
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Pending comment 1", { exact: true }).waitFor();

    // Then matched comments do not ask the reader to place them again
    await expect(page.getByRole("button", { name: "Choose new line", exact: true })).toHaveCount(0);
  });

  test("pending comments can be recovered from the Comments panel after a push", async ({
    page,
    biff,
  }) => {
    // Given a saved comment whose selected code changed
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Recover me from Comments.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await expect.poll(async () => (await pendingComments(biff)).length).toBe(1);
    // And a push replaced the selected line
    await push(biff, "d".repeat(40), replacedPatch);
    await page.reload();

    // When choosing a new location through Comments
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page
      .locator(".file-comment-thread")
      .filter({ hasText: "Recover me from Comments." })
      .waitFor();
    await page.getByRole("button", { name: "Choose new line", exact: true }).click();
    await composeComment(page);

    // Then the composer retains the original text for the new location
    await expect(page.getByLabel("Inline comment", { exact: true })).toHaveValue(
      "Recover me from Comments.",
    );
  });

  test("edits after reload advance the restored version even when the clock moves backward", async ({
    page,
    biff,
  }) => {
    // Given the browser restores a draft saved locally when its clock was ahead
    await createPullRequest(biff);
    const pendingVersion = Date.now() + 60_000;
    await page.addInitScript(
      (pendingVersion) =>
        localStorage.setItem(
          "biff:review-current:example/project/12",
          JSON.stringify({
            commitId: "a".repeat(40),
            body: "Restored",
            comments: [],
            pendingVersion,
          }),
        ),
      pendingVersion,
    );
    await page.goto("/pr/example/project/12");
    await expect.poll(() => savedSummary(biff)).toBe("Restored");
    // When the reader edits the restored draft
    await page.locator(".pr-title-button").click();
    const saved = page.waitForResponse(/\/pr\.savePendingReview$/);
    await page.getByLabel("Review summary", { exact: true }).fill("Next edit");
    await saved;
    // Then the server accepts the edit at a higher version
    expect(await biff.api.pr.pendingReview.query({ pr })).toMatchObject({
      body: "Next edit",
      version: pendingVersion + 1,
    });
  });

  test("edits advance the server version when the browser clock is behind", async ({
    page,
    biff,
  }) => {
    // Given only the server has a draft and its version is ahead of the browser clock
    await createPullRequest(biff);
    const version = Date.now() + 60_000;
    await biff.api.pr.savePendingReview.mutate({
      pr,
      commitId: head,
      body: "Confirmed",
      comments: [],
      version,
    });
    await page.goto("/pr/example/project/12");
    await page.locator(".pr-title-button").click();
    const summary = page.getByLabel("Review summary", { exact: true });
    await expect(summary).toHaveValue("Confirmed");
    // When the reader edits the confirmed summary
    const saved = page.waitForResponse(/\/pr\.savePendingReview$/);
    await summary.fill("Next edit");
    await saved;
    // Then the server accepts the new wording at the next version
    expect(await biff.api.pr.pendingReview.query({ pr })).toMatchObject({
      body: "Next edit",
      version: version + 1,
    });
  });

  test("an unsaved copy without a pending version gets a fresh version", async ({ page, biff }) => {
    // Given an older client stored unsaved text alongside the last confirmed version
    await createPullRequest(biff);
    await page.addInitScript(() =>
      localStorage.setItem(
        "biff:review-current:example/project/12",
        JSON.stringify({ commitId: "a".repeat(40), body: "Unsaved", comments: [], version: 7 }),
      ),
    );
    // When the browser saves that copy on load
    const saved = page.waitForResponse(/\/pr\.savePendingReview$/);
    await page.goto("/pr/example/project/12");
    await saved;
    // Then the server receives a newer edit
    expect((await biff.api.pr.pendingReview.query({ pr })).version).toBeGreaterThan(7);
  });

  test("a saved browser copy from the previous release does not replace the server's draft", async ({
    page,
    biff,
  }) => {
    // Given the server holds a summary
    await createPullRequest(biff);
    await biff.api.pr.savePendingReview.mutate({
      pr,
      commitId: head,
      body: "The server's summary.",
      comments: [],
      version: Date.now(),
    });
    // And the previous release left an already saved browser copy with older text
    await page.addInitScript(() =>
      localStorage.setItem(
        "biff:review-current:example/project/12",
        JSON.stringify({
          commitId: "a".repeat(40),
          body: "Old copy.",
          comments: [],
          browserPending: false,
        }),
      ),
    );

    // When the reader opens the PR overview
    await page.goto("/pr/example/project/12");
    await page.locator(".pr-title-button").click();

    // Then the summary is the server's
    await expect(page.getByLabel("Review summary", { exact: true })).toHaveValue(
      "The server's summary.",
    );
  });

  test("a pending review refresh keeps the preview while the post response is delayed", async ({
    page,
    biff,
  }) => {
    // Given a comment on line 3
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Keep this preview.");
    // And the browser is still waiting for both sources of the published comment
    const posted = await holdResponses(page, "pr.postInlineComment");
    const conversation = await holdResponses(page, "pr.conversation");
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await posted.answered;

    // When the tab regains focus and learns that the pending review is empty
    await refreshPendingReview(page);

    // Then the inline preview is still available on the original line
    await expect(
      page.getByRole("button", { name: /Open comments on line 3: .*Keep this preview/ }),
    ).toBeVisible();
    await posted.release();
    await conversation.release();
  });

  test("a comment published after a push stays on the line in the open diff", async ({
    page,
    biff,
  }) => {
    // Given a comment composed on line 3
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Keep the original line.");
    // And a push moves the unchanged hunk down ten lines
    await pushWithHeader(biff);

    // When Biff publishes on line 13 and refreshes the GitHub conversation
    const refreshed = await holdResponses(page, "pr.conversation", (input) =>
      Boolean(input.refresh),
    );
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await refreshed.answered;
    await refreshed.release();

    // Then the GitHub preview still appears on line 3 in the open diff
    await expect(
      page.locator('[data-biff-comment-preview][data-thread-type="github"]'),
    ).toHaveAccessibleName(/Open comments on line 3: .*Keep the original line/);
  });

  test("a GitHub comment keeps its line in the open diff after a push", async ({ page, biff }) => {
    // Given a reader who sees a teammate's comment on line 3
    await createPullRequest(biff);
    await biff.fakes.comments.create.mutate({
      alias: "example/project/12",
      path: "src/reviews.ts",
      line: 3,
      body: "Is this enough?",
    });
    await page.goto("/pr/example/project/12");
    const preview = page.getByRole("button", { name: /Open comments on line 3: .*Is this enough/ });
    await preview.waitFor();
    // When a push moves the code to line 13 and Biff reads the comments again
    await pushWithHeader(biff);
    // `d…` is the pushed head. Its SHA in a response means the tab received the comment's new line.
    const read = page.waitForResponse(
      async (response) =>
        response.url().includes("pr.conversation") &&
        (await response.text()).includes(`"commitId":"${"d".repeat(40)}"`),
    );
    await biff.api.pr.conversation.query({
      pr: { repo: "example/project", number: 12 },
      refresh: true,
    });
    await (await read).finished();
    // Then the comment is still on line 3 of the open diff
    await expect(preview).toBeVisible();
  });

  test("a pending comment keeps its line in the open diff after a push", async ({ page, biff }) => {
    // Given a reader who added a comment on line 3 to their review
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Check this limit.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await expect.poll(() => pendingComments(biff)).toHaveLength(1);
    // When a push moves the code to line 13 and the reader returns to the tab
    await pushWithHeader(biff);
    await refreshPendingReview(page);
    await page.getByRole("status", { name: "PR update", exact: true }).waitFor();
    // Then the comment is still on line 3 of the open diff
    await expect(
      page.getByRole("button", { name: /Open comments on line 3: .*Check this limit/ }),
    ).toBeVisible();
  });

  test("the reader can post a pending comment from the open diff after a push", async ({
    page,
    biff,
  }) => {
    // Given a reader who added a comment on line 3 to their review
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Check this limit.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await expect.poll(() => pendingComments(biff)).toHaveLength(1);
    // And a push that moves the code to line 13
    await pushWithHeader(biff);
    await refreshPendingReview(page);
    await page.getByRole("status", { name: "PR update", exact: true }).waitFor();
    // When the reader opens the comment and posts it
    await page.getByRole("button", { name: /Open comments on line 3: .*Check this/ }).click();
    const posted = page.waitForResponse(/\/api\/trpc\/pr\.postInlineComment$/);
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await (await posted).finished();
    // Then GitHub has the comment on the code's new line
    const { published } = await biff.fakes.pullRequests.read.query({ alias: "example/project/12" });
    expect(published.inline).toMatchObject([{ path: "src/reviews.ts", line: 13 }]);
  });

  test("a GitHub poll replaces the draft even if the publication response arrives later", async ({
    page,
    biff,
  }) => {
    // Given a comment on line 3 whose publication response is delayed
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Show me once.");
    const posted = await holdResponses(page, "pr.postInlineComment");
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await posted.answered;

    // When the conversation poll reports the published comment first
    await page.locator('[data-biff-comment-preview][data-thread-type="github"]').waitFor();

    // Then the gutter counts the comment once
    await expect(
      page.getByRole("button", { name: "1 comment on line 3", exact: true }),
    ).toBeVisible();
    await posted.release();
  });

  test("reloading after publication shows the GitHub preview at its new line", async ({
    page,
    biff,
  }) => {
    // Given a push moves the selected line from 3 to 13
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Follow the edit.");
    await pushWithHeader(biff);
    // And GitHub accepts the comment on the new head
    const posted = page.waitForResponse(/\/api\/trpc\/pr\.postInlineComment$/);
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await (await posted).finished();

    // When the reader opens the new diff
    await page.reload();

    // Then the preview follows the hunk to line 13
    await expect(
      page.getByRole("button", { name: /Open comments on line 13: .*Follow the edit/ }),
    ).toBeVisible();
  });

  test("saving new text while the post response is delayed creates a separate draft", async ({
    page,
    biff,
  }) => {
    // Given the server has published the comment but the browser still shows its draft
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Original comment.");
    const posted = await holdResponses(page, "pr.postInlineComment");
    const conversation = await holdResponses(page, "pr.conversation");
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await posted.answered;
    // And the pending review has already dropped the original comment
    await refreshPendingReview(page);

    // When the reader reopens the preview and saves different text for review
    await page.getByRole("button", { name: /Open comments on line 3: .*Original comment/ }).click();
    await page.getByLabel("Inline comment", { exact: true }).fill("Save this for later.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await posted.release();
    await conversation.release();

    // Then publication of the original comment leaves the new draft intact
    await expect
      .poll(() => pendingComments(biff))
      .toMatchObject([{ body: "Save this for later." }]);
  });

  test("the Review comments panel shows the same line as the open diff after a push", async ({
    page,
    biff,
  }) => {
    // Given the reader composes a comment on line 3
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Check this line.");
    // And the hunk moves to line 13 before GitHub accepts the comment
    await pushWithHeader(biff);
    const refreshed = await holdResponses(page, "pr.conversation", (input) =>
      Boolean(input.refresh),
    );
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await refreshed.answered;
    await refreshed.release();

    // When the reader opens Review comments without loading the newer diff
    await page.getByRole("button", { name: "Review comments", exact: true }).click();

    // Then the thread points to the line the reader selected
    const thread = page.locator(".file-comment-thread").filter({ hasText: "Check this line." });
    await expect(thread.locator(".file-comment-path")).toHaveText("src/reviews.ts:L3");
  });

  test("an unsent edit stays accessible after the original comment posts", async ({
    page,
    biff,
  }) => {
    // Given the reader edits a draft while the GitHub response is in transit
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Original comment.");
    const posted = await holdResponses(page, "pr.postInlineComment");
    const conversation = await holdResponses(page, "pr.conversation");
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await posted.answered;
    // And the reader leaves the new text unsent
    await page.getByRole("button", { name: /Open comments on line 3: .*Original comment/ }).click();
    await page.getByLabel("Inline comment").fill("My later edit.");
    await page.keyboard.press("Escape");
    // When the original comment finishes posting
    await posted.release();
    await conversation.release();
    await page.locator('[data-biff-comment-preview][data-thread-type="github"]').waitFor();
    // Then the reader can reopen the separate edit
    await page.getByRole("button", { name: "Unsent edit · src/reviews.ts:3" }).click();
    await expect(page.getByLabel("Inline comment")).toHaveValue("My later edit.");
  });

  test("an unsent private question stays with its original PR head", async ({ page, biff }) => {
    // Given a private draft about the original page size
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByRole("button", { name: "Ask AI" }).click();
    await page.getByLabel("AI question").fill("Why 50?");
    // And a push changes the page size on the same line
    await push(biff, "d".repeat(40), replacedPatch);
    // When the reader starts a question on the new head
    await page.reload();
    await composeComment(page);
    await page.getByRole("button", { name: "Ask AI" }).click();
    // Then the new question starts empty
    await expect(page.getByLabel("AI question")).toHaveValue("");
  });

  test("posting a moved comment removes the original from the pending review", async ({
    page,
    biff,
  }) => {
    // Given a saved comment whose line changed in a push
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Check this limit.");
    await page.getByRole("button", { name: "Add to Review" }).click();
    await expect.poll(() => pendingComments(biff)).toHaveLength(1);
    // And the reader chooses a replacement line
    await push(biff, "d".repeat(40), replacedPatch);
    await page.reload();
    await page.locator(".pr-title-button").click();
    await page.getByRole("button", { name: "Choose new line" }).click();
    await composeComment(page);
    // When the reader posts immediately
    await page.getByRole("button", { name: "Post to GitHub" }).click();
    await page.locator('[data-biff-comment-preview][data-thread-type="github"]').waitFor();
    // Then the review has no pending copy to publish again
    expect(await pendingComments(biff)).toEqual([]);
  });

  test("moving a pending comment onto a line with a published thread keeps the draft", async ({
    page,
    biff,
  }) => {
    // Given a draft whose original hunk changed
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Check this limit.");
    await page.getByRole("button", { name: "Add to Review" }).click();
    await expect.poll(() => pendingComments(biff)).toHaveLength(1);
    await push(biff, "d".repeat(40), replacedPatch);
    // And line 8 already has a GitHub thread
    await biff.fakes.comments.create.mutate({
      alias,
      author: "alice",
      body: "Why filter here?",
      path: "src/reviews.ts",
      line: 8,
    });
    await biff.api.pr.conversation.query({ pr, refresh: true });
    await page.reload();
    const destination = page.locator(
      '[data-content] > [data-line="8"][data-line-type="change-addition"]',
    );
    await destination.locator("[data-biff-comment-preview]").waitFor();
    // When the reader chooses the occupied row
    await page.locator(".pr-title-button").click();
    await page.getByRole("button", { name: "Choose new line" }).click();
    await destination.click({ position: { x: 10, y: 5 } });
    await page.keyboard.press("c");
    // Then the composer shows the comment being moved
    await expect(page.getByLabel("Inline comment")).toHaveValue("Check this limit.");
  });

  test("editing an outdated comment cannot publish it on replacement code", async ({
    page,
    biff,
  }) => {
    // Given a saved comment whose code was replaced
    await createPullRequest(biff);
    await openOutdatedComment(page, biff);
    // When the reader edits only the words
    await page.getByLabel("Inline comment").fill("Why keep this limit?");
    // Then posting still requires an explicit location
    await expect(page.getByRole("button", { name: "Post to GitHub" })).toBeDisabled();
  });

  test("saving new wording for an outdated comment keeps its original location", async ({
    page,
    biff,
  }) => {
    // Given a saved comment whose code was replaced
    await createPullRequest(biff);
    await openOutdatedComment(page, biff);
    // When the reader saves new wording without choosing a line
    await page.getByLabel("Inline comment").fill("Why keep this limit?");
    const saved = page.waitForResponse(/\/pr\.savePendingReview$/);
    await page.getByRole("button", { name: "Add to Review" }).click();
    await saved;
    // Then Biff still excludes the edit from submission on the new head
    expect(await pendingComments(biff)).toMatchObject([
      { body: "Why keep this limit?", commitId: head, needsReanchoring: true },
    ]);
  });

  test("saving the first overview comment keeps the editor on that comment", async ({
    page,
    biff,
  }) => {
    // Given two pending comments on different lines
    await createPullRequest(biff);
    await biff.api.pr.savePendingReview.mutate({
      pr,
      commitId: head,
      version: 1,
      body: "",
      comments: [3, 8].map((line) => ({
        id: crypto.randomUUID(),
        path: "src/reviews.ts",
        side: "RIGHT",
        line,
        body: `Line ${line}.`,
      })),
    });
    await page.goto("/pr/example/project/12");
    await page.locator(".pr-title-button").click();
    // When the reader pauses typing long enough for the server to save the first edit
    const saved = page.waitForResponse(/\/pr\.savePendingReview$/);
    await page.getByLabel("Pending comment 1").fill("Updated first line.");
    await (await saved).finished();
    await refreshPendingReview(page);
    // Then the focused editor still holds the edited comment
    await expect(page.getByLabel("Pending comment 1")).toHaveValue("Updated first line.");
  });

  test("recovering an edit after removal still requires a new location", async ({ page, biff }) => {
    // Given an unsent edit to a comment on replaced code
    await createPullRequest(biff);
    await openOutdatedComment(page, biff);
    await page.getByLabel("Inline comment").fill("Why keep this limit?");
    await page.keyboard.press("Escape");
    // And the reader removes the original from the overview
    await page.locator(".pr-title-button").click();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect.poll(() => pendingComments(biff)).toEqual([]);
    // When the reader reloads and recovers the edit
    await page.reload();
    await page.getByRole("button", { name: "Unsent edit · src/reviews.ts:3" }).click();
    // Then the old location still prevents publication
    await expect(page.getByRole("button", { name: "Post to GitHub" })).toBeDisabled();
  });

  test("editing different comments in two tabs keeps both pending threads", async ({
    page,
    biff,
  }) => {
    // Given both tabs loaded the same two pending comments
    await createPullRequest(biff);
    const comments = [3, 8].map((line) => ({
      id: crypto.randomUUID(),
      path: "src/reviews.ts",
      side: "RIGHT" as const,
      line,
      body: `Line ${line}.`,
    }));
    await biff.api.pr.savePendingReview.mutate({
      pr,
      commitId: head,
      version: 1,
      body: "",
      comments,
    });
    const other = await page.context().newPage();
    for (const tab of [page, other]) {
      await tab.goto("/pr/example/project/12");
      await tab.locator(".pr-title-button").click();
      await tab.getByLabel("Pending comment 2").waitFor();
    }
    // And the second tab has not received the first tab's edit
    const refresh = await holdRequests(other, "pr.pendingReview");
    const first = page.waitForResponse(/\/pr\.savePendingReview$/);
    await page.getByLabel("Pending comment 1").fill("First edit.");
    await (await first).finished();
    // When the second tab saves a different comment
    const second = other.waitForResponse(/\/pr\.savePendingReview$/);
    await other.getByLabel("Pending comment 2").fill("Second edit.");
    await (await second).finished();
    await refresh.release();
    // Then the last save still references both original threads
    expect((await pendingComments(biff)).map((entry) => entry.id)).toEqual(
      comments.map((entry) => entry.id),
    );
  });

  test("the overview reports a failed pending review load once", async ({ page, biff }) => {
    // Given the diff viewer cannot load its pending review
    await createPullRequest(biff);
    await failRequests(page, "pr.pendingReview", "Pending review unavailable");
    await page.goto("/pr/example/project/12");
    // When the overview opens over that diff
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Review summary").waitFor();
    // Then Activity offers a single failure for the shared request
    await expect(
      page.locator(".activity-failure").filter({ hasText: "Pending review unavailable" }),
    ).toHaveCount(1);
  });

  test("a newer server review cannot discard a line draft that is still saving", async ({
    page,
    biff,
  }) => {
    // Given the reader added a new comment and its save is still in transit
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment").fill("Keep my new comment.");
    const held = await holdRequests(page, "pr.savePendingReview");
    await page.getByRole("button", { name: "Add to Review" }).click();
    await held.waitForHeld(1);
    // And another tab saved a newer review first
    await biff.api.pr.savePendingReview.mutate({
      pr,
      commitId: head,
      version: Date.now(),
      body: "Newer summary.",
      comments: [],
    });
    // When the server ignores the older save and the reader reloads
    await held.release();
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Review summary").waitFor();
    await page.reload();
    await composeComment(page);
    // Then the original line still has its unsaved text
    await expect(page.getByLabel("Inline comment")).toHaveValue("Keep my new comment.");
  });

  test("closing an editor reopened during a save clears its confirmed edit", async ({
    page,
    biff,
  }) => {
    // Given the pending editor is open when its save comes back
    await createPullRequest(biff);
    await reopenDuringSave(page);
    // When the reader closes it and submits the review
    await page.keyboard.press("Escape");
    await page.locator(".pr-title-button").click();
    const posted = page.waitForResponse(/\/pr\.submitReview$/);
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    await (await posted).finished();
    await page.locator('[data-biff-comment-preview][data-thread-type="github"]').waitFor();
    // Then the saved text does not reappear as an unsent edit
    await expect(page.getByRole("button", { name: /Unsent edit/ })).toHaveCount(0);
  });

  test("closing a reopened editor keeps newer words after the previous edit saves", async ({
    page,
    biff,
  }) => {
    // Given the reader has changed the wording again since adding the comment to the review
    await createPullRequest(biff);
    await reopenDuringSave(page);
    await page.getByLabel("Inline comment").fill("Still editing.");
    // When the reader closes the editor and reloads
    await page.keyboard.press("Escape");
    await page.reload();
    await page.getByRole("button", { name: /Open comments on line 3: .*Revised/ }).click();
    // Then the additional edit survives
    await expect(page.getByLabel("Inline comment")).toHaveValue("Still editing.");
  });

  test("correcting an optimistic preview retires the original line draft", async ({
    page,
    biff,
  }) => {
    // Given the reader reopened the preview before the first save finished
    await createPullRequest(biff);
    const held = await openSavingComment(page);
    // When the reader saves corrected wording
    await page.getByLabel("Inline comment").fill("Corrected.");
    await page.getByRole("button", { name: "Add to Review" }).click();
    await held.waitForHeld(2);
    await held.release();
    // Then starting a new comment on the same line leaves the old wording behind
    await page.goto("/mobile/pr/example/project/12");
    await page.locator('[data-content] > [data-line-index="3,2"]').click();
    await expect(page.getByLabel("Inline comment")).toHaveValue("");
  });

  test("deleting an optimistic preview retires the original line draft", async ({ page, biff }) => {
    // Given the reader reopened the preview before the first save finished
    await createPullRequest(biff);
    const held = await openSavingComment(page);
    // When the reader deletes it before either save finishes
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await held.waitForHeld(2);
    await held.release();
    await page.reload();
    await composeComment(page);
    // Then the deleted words stay gone
    await expect(page.getByLabel("Inline comment")).toHaveValue("");
  });

  test("line drafts from the first three-action release still open on the same comparison", async ({
    page,
    biff,
  }) => {
    // Given that release persisted only the body and private submission ID
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.evaluate(
      (key) => {
        const bodies = {
          "src/reviews.ts:RIGHT:3": { body: "Older draft.", id: crypto.randomUUID() },
        };
        localStorage.setItem(key, JSON.stringify({ bodies }));
      },
      `biff:discussion:${alias}:${"b".repeat(40)}:${head}`,
    );
    // When the reader reloads and opens line 3
    await page.reload();
    await composeComment(page);
    // Then the original text is available for editing
    await expect(page.getByLabel("Inline comment")).toHaveValue("Older draft.");
  });

  test("an overview correction supersedes an inline edit still saving", async ({ page, biff }) => {
    // Given the reader saved a pending comment and edited it inline
    await createPullRequest(biff);
    const first = await openSavingComment(page);
    await first.release();
    await expect.poll(() => pendingComments(biff)).toHaveLength(1);
    const saving = await holdRequests(page, "pr.savePendingReview");
    await page.getByLabel("Inline comment").fill("First revision.");
    await page.getByRole("button", { name: "Add to Review" }).click();
    await saving.waitForHeld(1);
    // When the reader corrects that edit in the overview before confirmation
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Pending comment 1").fill("Second revision.");
    await saving.waitForHeld(2);
    await saving.release();
    await page.reload();
    await page.getByRole("button", { name: /Open comments on line 3: .*Second revision/ }).click();
    // Then the editor agrees with the saved preview
    await expect(page.getByLabel("Inline comment")).toHaveValue("Second revision.");
  });

  test("a save confirmed after leaving the diff clears the transferred line draft", async ({
    page,
    biff,
  }) => {
    // Given the reader navigated away while a comment was saving
    await createPullRequest(biff);
    await syncInbox(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    const held = await holdRequests(page, "pr.savePendingReview");
    await page.getByLabel("Inline comment").fill("Published before returning.");
    await page.getByRole("button", { name: "Add to Review" }).click();
    await held.waitForHeld(1);
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("link", { name: "My PRs" })
      .click();
    await page.getByRole("link", { name: "Improve the viewer" }).waitFor();
    // When Biff saves the comment and the review publishes before the diff opens again
    const response = page.waitForResponse(/\/pr\.savePendingReview$/);
    await held.release();
    await (await response).finished();
    await biff.api.pr.submitReview.mutate({
      pr,
      commitId: head,
      event: "COMMENT",
      body: "",
      comments: await pendingComments(biff),
      submissionId: crypto.randomUUID(),
    });
    await page.goto("/mobile/pr/example/project/12");
    await page.locator('[data-content] > [data-line-index="3,2"]').click();
    // Then the line has no second copy of the published text
    await expect(page.getByLabel("Inline comment")).toHaveValue("");
  });

  test("the inbox overview can retry loading a pending review without opening the diff", async ({
    page,
    biff,
  }) => {
    // Given a saved summary and an unavailable pending review
    await createPullRequest(biff);
    await syncInbox(biff);
    await biff.api.pr.savePendingReview.mutate({
      pr,
      commitId: head,
      version: 1,
      body: "Saved summary.",
      comments: [],
    });
    const failed = await failRequests(page, "pr.pendingReview", "Pending review unavailable");
    await page.goto("/prs");
    await page.getByLabel("Actions for PR 12", { exact: true }).click();
    await page.getByRole("button", { name: "PR overview", exact: true }).click();
    await page
      .getByRole("dialog")
      .locator(".activity-slot[data-activity-state=error] button.activity-toggle")
      .click();
    // When the reader retries after the server recovers
    await failed.stop();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    // Then the overview shows the saved summary
    await expect(page.getByLabel("Review summary")).toHaveValue("Saved summary.");
  });

  test("publishing from a fresh inbox clears the saved copy of a line draft", async ({
    page,
    biff,
  }) => {
    // Given the tab closed before the diff received confirmation of a pending save
    await createPullRequest(biff);
    await syncInbox(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    const saving = await holdResponses(page, "pr.savePendingReview");
    await page.getByLabel("Inline comment").fill("Publish from the inbox.");
    await page.getByRole("button", { name: "Add to Review" }).click();
    await saving.answered;
    // And a fresh page restored the review without opening the diff
    const inbox = await page.context().newPage();
    await page.close();
    await inbox.goto("/prs");
    await inbox.getByLabel("Actions for PR 12", { exact: true }).click();
    await inbox.getByRole("button", { name: "PR overview", exact: true }).click();
    await inbox.getByLabel("Pending comment 1").waitFor();
    // When the reader publishes the review and returns to the same line
    const posted = inbox.waitForResponse(/\/pr\.submitReview$/);
    await inbox.getByRole("button", { name: "Comment", exact: true }).click();
    await (await posted).finished();
    await inbox.goto("/mobile/pr/example/project/12");
    await inbox.locator('[data-content] > [data-line-index="3,2"]').click();
    // Then the published text is no longer offered as a new comment
    await expect(inbox.getByLabel("Inline comment")).toHaveValue("");
  });

  test("mobile leaves a recovered outdated edit off the replacement line", async ({
    page,
    biff,
  }) => {
    // Given the reader edited an outdated draft and then removed the original
    await createPullRequest(biff);
    await openOutdatedComment(page, biff);
    await page.getByLabel("Inline comment").fill("Why keep this limit?");
    await page.keyboard.press("Escape");
    await page.locator(".pr-title-button").click();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await expect.poll(() => pendingComments(biff)).toEqual([]);
    // When the reader opens the unsent edit on mobile
    await page.goto("/mobile/pr/example/project/12");
    await page.getByRole("button", { name: "Unsent edit · src/reviews.ts:3" }).click();
    await page.getByLabel("Inline comment").waitFor();
    await page.locator('[data-content] > [data-line-index="3,2"]').waitFor();
    // Then the replacement code has no pinned comment
    await expect(page.locator("[data-biff-pinned]")).toHaveCount(0);
  });
});

/** Hold the original save so the reader can edit or delete the preview before confirmation. */
async function openSavingComment(page: Page) {
  await page.goto("/pr/example/project/12");
  await composeComment(page);
  await page.getByLabel("Inline comment").fill("Original.");
  const held = await holdRequests(page, "pr.savePendingReview");
  await page.getByRole("button", { name: "Add to Review" }).click();
  await held.waitForHeld(1);
  await page.getByRole("button", { name: /Open comments on line 3: .*Original/ }).click();
  return held;
}

/** Reopen a pending editor before the server acknowledges its change of wording. */
async function reopenDuringSave(page: Page): Promise<void> {
  await page.goto("/pr/example/project/12");
  await composeComment(page);
  await page.getByLabel("Inline comment").fill("Original.");
  const original = page.waitForResponse(/\/pr\.savePendingReview$/);
  await page.getByRole("button", { name: "Add to Review" }).click();
  await (await original).finished();
  await page.getByRole("button", { name: /Open comments on line 3: .*Original/ }).click();
  const refresh = await holdRequests(page, "pr.pendingReview");
  const save = await holdResponses(page, "pr.savePendingReview");
  await page.getByLabel("Inline comment").fill("Revised.");
  await page.getByRole("button", { name: "Add to Review" }).click();
  await save.answered;
  await page.getByRole("button", { name: /Open comments on line 3: .*Revised/ }).click();
  const response = page.waitForResponse(/\/pr\.savePendingReview$/);
  await save.release();
  await (await response).finished();
  await refresh.release();
}

/** Save a comment on the old limit, replace the line and reopen the comment from the PR list. */
async function openOutdatedComment(page: Page, biff: Biff): Promise<void> {
  await page.goto("/pr/example/project/12");
  await composeComment(page);
  await page.getByLabel("Inline comment").fill("Why 50?");
  await page.getByRole("button", { name: "Add to Review" }).click();
  await expect.poll(() => pendingComments(biff)).toHaveLength(1);
  await push(biff, "d".repeat(40), replacedPatch);
  await page.reload();
  await page.getByRole("button", { name: "Review comments", exact: true }).click();
  await page.locator(".file-comment-thread").filter({ hasText: "Why 50?" }).click();
}

const alias = "example/project/12";
const pr = { repo: "example/project", number: 12 };

/** PR 12's first head. */
const head = "a".repeat(40);

/** A head older than any of PR 12's heads. Only the old browser copies of the draft name it. */
const previous = "b".repeat(40);

/** `demo.diff`, whose files are `src/reviews.ts`, `src/schema/review.graphql` and `src/settings.json`. */
const demoPatch = readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8");

/**
 * `demo.diff` with line 3's new `PAGE_SIZE` at 60 instead of 50, so a comment on line 3 no longer
 * matches.
 */
const replacedPatch = demoPatch.replace("+const PAGE_SIZE = 50;", "+const PAGE_SIZE = 60;");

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

/**
 * Push `sha` to PR 12, whose diff is then `patch`, and have Biff sync it.
 *
 * Pushing an earlier SHA again is a force-push.
 *
 * Each file's text comes from `patch` unless `files` gives it, as it must when a hunk skips lines.
 */
async function push(
  biff: Biff,
  sha: string,
  patch: string,
  files: Record<string, FileChange> = filesFromPatch(patch),
): Promise<void> {
  await biff.fakes.pushes.create.mutate({ alias, head: sha, files, patch });
  await syncPullRequest(biff, { repo: "example/project", number: 12 });
}

/** Move the unchanged hunk down ten lines on both sides of the diff. */
async function pushWithHeader(biff: Biff): Promise<void> {
  const files = filesFromPatch(demoPatch);
  const reviews = files["src/reviews.ts"]!;
  const above = Array.from({ length: 10 }, (_, index) => `// Line ${index + 1}\n`).join("");
  await push(biff, "d".repeat(40), demoPatch.replace("@@ -1,15 +1,21 @@", "@@ -11,15 +11,21 @@"), {
    ...files,
    "src/reviews.ts": { before: above + reviews.before, after: above + reviews.after },
  });
}

/** Have Biff read both inbox tabs from GitHub, so My PRs lists PR 12. */
async function syncInbox(biff: Biff): Promise<void> {
  for (const tab of ["authored", "requested"] as const) {
    await biff.api.inbox.refresh.mutate({ tab });
    await expect
      .poll(async () => (await biff.api.inbox.list.query({ tab })).refreshing)
      .toBe(false);
  }
}

/** Store a draft the way older releases kept it in the browser: on `previous`, with summary `body`. */
async function saveLegacyDraft(page: Page, body: string): Promise<void> {
  await page.evaluate(
    (draft) =>
      localStorage.setItem("biff:review:/api/github/pr/example/project/12", JSON.stringify(draft)),
    { commitId: previous, body, comments: [] },
  );
}

/** The pending comments the server saved in PR 12's pending review. */
async function pendingComments(biff: Biff) {
  return (await biff.api.pr.pendingReview.query({ pr })).comments;
}

/** The review summary the server saved for PR 12. The browser saves the draft after a short pause. */
async function savedSummary(biff: Biff): Promise<string> {
  return (await biff.api.pr.pendingReview.query({ pr })).body;
}

/** Select the demo's added line before invoking the comment shortcut. */
async function composeComment(page: Page): Promise<void> {
  await page.locator('[data-content] > [data-line-index="3,2"]').click();
  await page.keyboard.press("c");
}

/** Regaining focus refreshes the pending review independently of the GitHub conversation. */
async function refreshPendingReview(page: Page): Promise<void> {
  const refreshed = page.waitForResponse(/\/api\/trpc\/pr\.pendingReview\?/);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await (await refreshed).finished();
}
