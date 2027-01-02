import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { withoutPublicationMarker } from "../../../src/server/github/publicationMarkers";
import { filesFromPatch } from "../../fakes/FakeWorkingCopyProvider";
import { failRequests, holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Review submission", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("g o opens the PR overview without focusing the review summary", async ({ page, biff }) => {
    // Given an open PR review
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();
    // When the reader presses g o
    await page.keyboard.press("g");
    await page.keyboard.press("o");
    // Then the overview is open
    const summary = page.getByRole("dialog").getByLabel("Review summary");
    await expect(summary).toBeVisible();
    // And the summary isn't focused, so typing can't change the draft
    await expect(summary).not.toBeFocused();
  });

  test("g a opens the PR overview and focuses the review summary", async ({ page, biff }) => {
    // Given a reader viewing a PR diff
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();
    // When the reader presses g then a
    await page.keyboard.press("g");
    await page.keyboard.press("a");
    // Then the review summary has keyboard focus
    await expect(page.getByLabel("Review summary", { exact: true })).toBeFocused();
  });

  test("a review submits the selected new-file line and summary", async ({ page, biff }) => {
    // Given the first added line in a PR's full diff
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader adds an inline comment and submits a review
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Please explain this constant.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Review summary").fill("One question.");
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "PR overview" })).toBeHidden();

    // Then GitHub has the review at the reviewed SHA, with the exact line coordinate
    // The dialog closes as the background write starts, before it reaches GitHub, so poll.
    await expect
      .poll(() => submittedReviews(biff))
      .toEqual([
        {
          commitId: head,
          body: "One question.",
          event: "COMMENT",
          comments: [
            {
              path: "src/reviews.ts",
              line: 3,
              side: "RIGHT",
              body: "Please explain this constant.",
            },
          ],
        },
      ]);
  });

  test("a failed GitHub write keeps the draft available for correction", async ({ page, biff }) => {
    // Given a PR whose review submission will fail
    await createPullRequest(biff);
    await rejectReviews(biff);
    await page.goto("/pr/example/project/12");
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Review summary").fill("Keep this draft.");

    // When submission fails
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    await activityFailure(page, "GitHub rejected this review");
    await page.locator(".pr-title-button").click();

    // Then the error is shown without clearing the draft
    await expect(page.getByLabel("Review summary")).toHaveValue("Keep this draft.");
  });

  test("Approve directly submits a review without requiring a summary", async ({ page, biff }) => {
    // Given an empty pending review
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator(".pr-title-button").click();

    // When the reader approves
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "PR overview" })).toBeHidden();

    // Then GitHub receives an approval for the current head
    // The dialog closes as the background write starts, before it reaches GitHub, so poll.
    await expect
      .poll(() => submittedReviews(biff))
      .toEqual([{ commitId: head, body: "", comments: [], event: "APPROVE" }]);
  });

  test("Request changes directly submits the written feedback", async ({ page, biff }) => {
    // Given a review summary
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Review summary").fill("Please handle the empty case.");

    // When the reader requests changes
    await page.getByRole("button", { name: "Request changes", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "PR overview" })).toBeHidden();

    // Then GitHub receives the requested outcome and summary
    // The dialog closes as the background write starts, before it reaches GitHub, so poll.
    await expect
      .poll(() => submittedReviews(biff))
      .toEqual([
        {
          commitId: head,
          body: "Please handle the empty case.",
          comments: [],
          event: "REQUEST_CHANGES",
        },
      ]);
  });

  test("new review submissions never include older drafts or their stale line anchors", async ({
    page,
    biff,
  }) => {
    // Given unsent text and an old-file line comment on a previous head
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.evaluate(
      (commitId) =>
        localStorage.setItem(
          "biff:review:/api/github/pr/example/project/12",
          JSON.stringify({
            commitId,
            body: "Old summary.",
            comments: [{ path: "old.ts", line: 99, side: "LEFT", body: "Old line." }],
          }),
        ),
      previous,
    );
    await page.reload();

    // When saving and submitting a new review comment on the current head
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Current line only.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await page.locator(".pr-title-button").click();
    await page
      .getByRole("group", { name: "Submit review", exact: true })
      .getByRole("button", { name: "Comment", exact: true })
      .click();

    // Then only the explicitly saved current-head comment is submitted
    await expect
      .poll(() => submittedReviews(biff))
      .toEqual([
        {
          commitId: head,
          event: "COMMENT",
          body: "",
          comments: [
            { path: "src/reviews.ts", line: 3, side: "RIGHT", body: "Current line only." },
          ],
        },
      ]);
  });

  test("failed review publication remains recoverable without browser storage", async ({
    page,
    biff,
  }) => {
    // Given a durable review comment whose GitHub submission will fail
    await createPullRequest(biff);
    await rejectReviews(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page
      .getByLabel("Inline comment", { exact: true })
      .fill("Recover this from Biff, not just my browser.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await page.locator(".pr-title-button").click();

    // When submission fails and the browser cache is subsequently lost
    await page
      .getByRole("group", { name: "Submit review", exact: true })
      .getByRole("button", { name: "Comment", exact: true })
      .click();
    await activityFailure(page, "GitHub rejected this review");
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.locator(".pr-title-button").click();

    // Then the server still returns the unpublished text
    await expect(page.getByLabel("Pending comment 1", { exact: true })).toHaveValue(
      "Recover this from Biff, not just my browser.",
    );
  });

  test("the pending review is locked while its review publishes", async ({ page, biff }) => {
    // Given a saved summary
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Review summary", { exact: true }).fill("The submitted summary.");
    await expect.poll(() => savedSummary(biff)).toBe("The submitted summary.");
    // And a submission that the browser holds before it reaches the server
    const held = await holdRequests(page, "pr.submitReview");

    // When the review is published and the overview reopened before GitHub answers
    await page
      .getByRole("group", { name: "Submit review", exact: true })
      .getByRole("button", { name: "Comment", exact: true })
      .click();
    await held.waitForHeld(1);
    await page.locator(".pr-title-button").click();

    // Then the summary cannot be edited until the publication ends
    await expect(page.getByLabel("Review summary", { exact: true })).toBeDisabled();
    await held.release();
  });

  test("retrying after a failed draft save and reload clears the submitted summary", async ({
    page,
    biff,
  }) => {
    // Given the browser cannot save the summary before submitting the review
    await createPullRequest(biff);
    const failed = await failRequests(page, "pr.savePendingReview", "Draft unavailable");
    await page.goto("/pr/example/project/12");
    await page.locator(".pr-title-button").click();
    const summary = page.getByLabel("Review summary", { exact: true });
    const submit = page.getByRole("button", { name: "Comment", exact: true });
    await summary.fill("Reviewed");
    await submit.click();
    await activityFailure(page, "Draft unavailable");
    // When the reader reloads, restores the unsaved copy and retries
    await failed.stop();
    await page.reload();
    await page.locator(".pr-title-button").click();
    await expect(summary).toHaveValue("Reviewed");
    const posted = page.waitForResponse(/\/pr\.submitReview$/);
    await submit.click();
    expect((await posted).ok()).toBe(true);
    await page.locator(".pr-title-button").click();
    // Then the published summary clears in both the browser and the database
    expect(await savedSummary(biff)).toEqual("");
    await expect(summary).toHaveValue("");
    expect(await submittedReviews(biff)).toHaveLength(1);
  });

  test("retrying after reload keeps a newer identical summary in the browser and on the server", async ({
    page,
    biff,
  }) => {
    // Given the reader submits a summary before its background save finishes
    await createPullRequest(biff);
    const failure = await rejectReviews(biff);
    await page.goto("/pr/example/project/12");
    await page.locator(".pr-title-button").click();
    const summary = page.getByLabel("Review summary", { exact: true });
    const submit = page.getByRole("button", { name: "Comment", exact: true });
    await summary.fill("Reviewed");
    await submit.click();
    await activityFailure(page, "GitHub rejected this review");
    // And another tab saves identical wording at a newer version
    const saved = await biff.api.pr.pendingReview.query({ pr });
    await biff.api.pr.savePendingReview.mutate({ ...saved, pr, version: (saved.version ?? 0) + 1 });
    await biff.fakes.githubFailures.delete.mutate(failure);
    // When the reader reloads and retries the submission
    await page.reload();
    await page.locator(".pr-title-button").click();
    await expect(summary).toHaveValue("Reviewed");
    const posted = page.waitForResponse(/\/pr\.submitReview$/);
    await submit.click();
    expect((await posted).ok()).toBe(true);
    await page.locator(".pr-title-button").click();
    // Then the newer summary remains pending in both places
    await expect(summary).toBeEnabled();
    await expect(summary).toHaveValue("Reviewed");
    expect(await savedSummary(biff)).toEqual("Reviewed");
  });

  test("publishing before autosave clears the submitted summary", async ({ page, biff }) => {
    // Given a newly typed summary
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator(".pr-title-button").click();
    await page.getByLabel("Review summary", { exact: true }).fill("The submitted summary.");
    // When the reader submits immediately and GitHub accepts the review
    await page
      .getByRole("group", { name: "Submit review", exact: true })
      .getByRole("button", { name: "Comment", exact: true })
      .click();
    await expect.poll(async () => (await submittedReviews(biff)).length).toBe(1);
    await page.locator(".pr-title-button").click();

    // Then the summary is empty
    await expect(page.getByLabel("Review summary", { exact: true })).toHaveValue("");
    expect(await savedSummary(biff)).toEqual("");
  });

  test("a new review submission replaces an earlier failed one in Activity", async ({
    page,
    biff,
  }) => {
    // Given a failed summary-free review containing a saved comment
    await createPullRequest(biff);
    const failure = await rejectReviews(biff);
    await page.goto("/pr/example/project/12");
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("The same saved comment.");
    await page.getByRole("button", { name: "Add to Review", exact: true }).click();
    await page.locator(".pr-title-button").click();
    await page
      .getByRole("group", { name: "Submit review", exact: true })
      .getByRole("button", { name: "Comment", exact: true })
      .click();
    await activityFailure(page, "GitHub rejected this review");
    // And a later submission with a summary is held before acknowledgement
    await biff.fakes.githubFailures.delete.mutate(failure);
    const held = await holdRequests(page, "pr.submitReview");

    // When publishing the same comment with an added summary
    await page.locator(".pr-title-button").click();
    await page
      .getByLabel("Review summary", { exact: true })
      .fill("Still reading, comments so far...");
    await page
      .getByRole("group", { name: "Submit review", exact: true })
      .getByRole("button", { name: "Comment", exact: true })
      .click();
    await held.waitForHeld(1);
    await held.release();
    await expect.poll(async () => (await submittedReviews(biff)).length).toBe(1);

    // Then the earlier failure and its Retry are gone
    await expect(
      page
        .locator(".activity-panel .activity-failure")
        .filter({ hasText: "GitHub rejected this review" }),
    ).toHaveCount(0);
  });
});

const alias = "example/project/12";
const pr = { repo: "example/project", number: 12 };

/** PR 12's head. Each review names it as the commit the reader reviewed. */
const head = "a".repeat(40);

/** An earlier head. An old browser copy of the draft names it. */
const previous = "b".repeat(40);

/** `demo.diff`, whose files are `src/reviews.ts`, `src/schema/review.graphql` and `src/settings.json`. */
const demoPatch = readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8");

/** Maps each review state on GitHub, such as `APPROVED`, back to the reader's event, `APPROVE`. */
const events: Record<string, string> = {
  APPROVED: "APPROVE",
  CHANGES_REQUESTED: "REQUEST_CHANGES",
  COMMENTED: "COMMENT",
};

/**
 * Open someone else's PR 12, "Improve the viewer", whose one commit is `demo.diff`.
 *
 * The reader can't approve or request changes on their own PR, so the author is someone else.
 */
async function createPullRequest(biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "Improve the viewer",
    author: "author",
    head,
    files: filesFromPatch(demoPatch),
    patch: demoPatch,
  });
}

/** Make GitHub reject review submissions until the returned failure is deleted. */
async function rejectReviews(biff: Biff): Promise<{ id: number }> {
  return biff.fakes.githubFailures.create.mutate({
    method: "submitReview",
    message: "GitHub rejected this review",
  });
}

/**
 * The reviews the reader submitted to PR 12, each with its line comments.
 *
 * Bodies lose Biff's hidden receipt markers, and each GitHub state maps back to the reader's event,
 * such as `APPROVED` to `APPROVE`.
 */
async function submittedReviews(biff: Biff) {
  const github = await biff.fakes.pullRequests.read.query({ alias });
  return github.published.reviews.map((review) => ({
    commitId: review.commit_id,
    body: withoutPublicationMarker(review.body),
    event: events[review.state!],
    comments: github.published.inline
      .filter((comment) => comment.pull_request_review_id === review.id)
      .map((comment) => ({
        path: comment.path,
        line: comment.line,
        side: comment.side,
        body: withoutPublicationMarker(comment.body),
      })),
  }));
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

/** Background failures report in Activity, which keeps its entries in the DOM while the panel is closed. */
function activityFailure(page: Page, text: string) {
  return page
    .locator(".activity-panel .activity-failure")
    .filter({ hasText: text })
    .first()
    .waitFor({ state: "attached" });
}
