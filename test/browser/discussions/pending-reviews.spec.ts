import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { filesFromPatch, type FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { holdRequests, holdResponses } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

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
    await page.getByRole("button", { name: "Save as Review Comment", exact: true }).click();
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
    await expect(
      page.getByRole("button", { name: "Save as Review Comment", exact: true }),
    ).toBeEnabled();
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
    await page.getByRole("button", { name: "Save as Review Comment", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await expect.poll(async () => (await pendingComments(biff)).length).toBe(1);
    // And GitHub accepts the publication, but its answer reaches the browser late
    const held = await holdResponses(page, "pr.postInlineComment");

    // When publishing, closing the composer, navigating away, and returning on a new head
    await page.getByRole("button", { name: /^\d+ (unread )?comments? on line 3$/ }).click();
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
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
    await page.getByRole("button", { name: "Save as Review Comment", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // When immediate publication fails
    await page.getByRole("button", { name: /^\d+ (unread )?comments? on line 3$/ }).click();
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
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
    await page.getByRole("button", { name: "Save as Review Comment", exact: true }).click();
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
    await page.getByRole("button", { name: "Save as Review Comment", exact: true }).click();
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
    await page.getByRole("button", { name: "Save as Review Comment", exact: true }).click();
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
    await page.getByRole("button", { name: "Save as Review Comment", exact: true }).click();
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
    await page.getByRole("button", { name: "Save as Review Comment", exact: true }).click();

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
    await page.getByRole("button", { name: "Save as Review Comment", exact: true }).click();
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
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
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
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await refreshed.answered;
    await refreshed.release();

    // Then the GitHub preview still appears on line 3 in the open diff
    await expect(
      page.locator('[data-biff-comment-preview][data-thread-type="github"]'),
    ).toHaveAccessibleName(/Open comments on line 3: .*Keep the original line/);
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
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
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
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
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
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await posted.answered;
    // And the pending review has already dropped the original comment
    await refreshPendingReview(page);

    // When the reader reopens the preview and saves different text for review
    await page.getByRole("button", { name: /Open comments on line 3: .*Original comment/ }).click();
    await page.getByLabel("Inline comment", { exact: true }).fill("Save this for later.");
    await page.getByRole("button", { name: "Save as Review Comment", exact: true }).click();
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
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await refreshed.answered;
    await refreshed.release();

    // When the reader opens Review comments without loading the newer diff
    await page.getByRole("button", { name: "Review comments", exact: true }).click();

    // Then the thread points to the line the reader selected
    const thread = page.locator(".file-comment-thread").filter({ hasText: "Check this line." });
    await expect(thread.locator(".file-comment-path")).toHaveText("src/reviews.ts:L3");
  });
});

const alias = "example/project/12";
const pr = { repo: "example/project", number: 12 };

/** PR 12's first head. */
const head = "a".repeat(40);

/** A head older than any of PR 12's heads. Only the old browser copies of the draft name it. */
const previous = "b".repeat(40);

/** `demo.diff`, whose files are `src/reviews.ts`, `schema/review.graphql` and `settings.json`. */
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
 * Push `sha` to PR 12, whose diff is then `patch`. Pushing an earlier SHA again is a force-push.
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
