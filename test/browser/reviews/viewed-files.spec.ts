import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { parsePatchFiles } from "@pierre/diffs";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import { filesFromPatch } from "../../fakes/FakeWorkingCopyProvider";
import { holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Viewed files", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("marking a file Viewed persists across a PR refresh", async ({ page, biff }) => {
    // Given an unviewed file in the full PR diff
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");

    // When the reader marks it viewed and refreshes the PR
    await page.getByRole("button", { name: "File reviewed", exact: true }).click();
    await viewedFile(page, "src/reviews.ts").waitFor({ state: "attached" });
    await page.reload();

    // Then the saved GitHub mark is loaded again
    await expect(viewedFile(page, "src/reviews.ts")).toHaveCount(1);
  });

  test("unreviewing a reviewed file clears its GitHub mark", async ({ page, biff }) => {
    // Given a file reviewed in Biff, which also marked it viewed on GitHub
    await createPullRequest(biff);
    await approveFile(biff, "src/reviews.ts");
    await page.goto("/pr/example/project/12");
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
    await page.keyboard.press("h");
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // When the reader clears its mark
    await page.getByRole("button", { name: "File reviewed", exact: true }).click();

    // Then the GitHub state is unviewed
    await expect.poll(() => viewedOnGitHub(biff, "src/reviews.ts")).toBe(false);
  });

  test("a failed GitHub sync preserves the local edit and offers retry", async ({ page, biff }) => {
    // Given a reviewed file, which Biff also marked viewed on GitHub
    await createPullRequest(biff);
    await approveFile(biff, "src/reviews.ts");
    // And GitHub rejects viewed updates
    await rejectViewed(biff);
    await page.goto("/pr/example/project/12");
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
    await page.keyboard.press("h");
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toBeEnabled();

    // When the reader tries to clear its mark
    await page.getByRole("button", { name: "File reviewed", exact: true }).click();
    await activityFailure(page);

    // Then the checkbox reflects the saved Biff edit despite the pending GitHub sync
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  test("Shift+L saves the current file as viewed and advances", async ({ page, biff }) => {
    // Given an unviewed PR file
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toBeEnabled();

    // When the reader marks it done with Shift+L
    await page.keyboard.press("Shift+L");

    // Then GitHub has the mark and the next file is selected
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
    await viewedFile(page, "src/reviews.ts").waitFor({ state: "attached" });
    await expect.poll(() => viewedOnGitHub(biff, "src/reviews.ts")).toBe(true);
  });

  test("Shift+L advances even when the background save fails", async ({ page, biff }) => {
    // Given GitHub will reject the viewed update
    await createPullRequest(biff);
    await rejectViewed(biff);
    await page.goto("/pr/example/project/12");
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toBeEnabled();

    // When the reader presses Shift+L
    await page.keyboard.press("Shift+L");

    // Then Activity identifies the failed file while navigation stays on the next file
    await expect(
      page
        .locator(".activity-panel .activity-entry")
        .filter({ hasText: "GitHub rejected this Viewed update" }),
    ).toHaveText("Review src/reviews.tsGitHub rejected this Viewed updateRetry");
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
  });

  test("Shift+L stays on the current file while the saved progress is loading", async ({
    page,
    biff,
  }) => {
    // Given a PR whose saved progress is still loading
    await createPullRequest(biff);
    const held = await holdRequests(page, "review.approvals");
    await page.goto("/pr/example/project/12");
    await held.waitForHeld(1);
    await expect(page.getByLabel("Current file")).toHaveText("reviews.ts");

    // When the reader presses Shift+L, and the saved progress then loads
    await page.keyboard.press("Shift+L");
    await held.release();

    // Then the same file is open and ready to approve
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toBeEnabled();
    await expect(page.getByLabel("Current file")).toHaveText("reviews.ts");
  });

  test("Shift+L advances past an already-viewed file without clearing its mark", async ({
    page,
    biff,
  }) => {
    // Given a file already reviewed in Biff, which also marked it viewed on GitHub
    await createPullRequest(biff);
    await approveFile(biff, "src/reviews.ts");
    await page.goto("/pr/example/project/12");
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
    await page.keyboard.press("h");
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // When the reader presses Shift+L
    await page.keyboard.press("Shift+L");

    // Then navigation advances and the saved mark remains viewed
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
    expect(await viewedOnGitHub(biff, "src/reviews.ts")).toBe(true);
  });

  test("Shift+L marks the final file without wrapping to the beginning", async ({ page, biff }) => {
    // Given the final PR file is selected and unviewed
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toBeEnabled();
    await page.keyboard.press("l");
    await page.keyboard.press("l");

    // When the reader finishes the last file
    await page.keyboard.press("Shift+L");

    // Then that file stays selected with its viewed mark saved
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByLabel("Current file")).toHaveText("settings.json");
    await expect.poll(() => viewedOnGitHub(biff, "settings.json")).toBe(true);
  });

  test("Shift+L advances through multiple files while their saves are pending", async ({
    page,
    biff,
  }) => {
    // Given saves are held until the reader has moved through the review
    await createPullRequest(biff);
    const held = await holdRequests(page, "review.saveApprovals");
    await page.goto("/pr/example/project/12");
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toBeEnabled();

    try {
      // When two files are marked before GitHub finishes either save
      await page.keyboard.press("Shift+L");
      await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
      await page.keyboard.press("Shift+L");

      // Then the last file is selected without waiting for either network response
      await expect(page.getByLabel("Current file")).toHaveText("settings.json");
    } finally {
      await held.waitForHeld(2);
      await held.release();
    }
  });

  test("background Viewed saves are retained for every skipped file", async ({ page, biff }) => {
    // Given two files whose viewed saves are delayed
    await createPullRequest(biff);
    const held = await holdRequests(page, "review.saveApprovals");
    await page.goto("/pr/example/project/12");
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toBeEnabled();

    // When the reader moves ahead twice and both saves then finish
    await page.keyboard.press("Shift+L");
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
    await page.keyboard.press("Shift+L");
    await held.waitForHeld(2);
    await held.release();
    await viewedFile(page, "schema/review.graphql").waitFor({ state: "attached" });
    await viewedFile(page, "src/reviews.ts").waitFor({ state: "attached" });

    // Then both previous files have their own saved GitHub marks
    await expect
      .poll(async () => (await biff.fakes.pullRequests.read.query({ alias })).viewed)
      .toEqual({ "src/reviews.ts": true, "schema/review.graphql": true });
  });

  test("a failed background Viewed save can be retried from the next file", async ({
    page,
    biff,
  }) => {
    // Given GitHub rejects the previous file's Viewed mark
    await createPullRequest(biff);
    const failure = await rejectViewed(biff);
    await page.goto("/pr/example/project/12");
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toBeEnabled();
    await page.keyboard.press("Shift+L");
    await activityFailure(page);
    // And GitHub becomes available again
    await biff.fakes.githubFailures.delete.mutate(failure);

    // When the failed mark is retried without going back
    await retryInActivity(page);
    await viewedFile(page, "src/reviews.ts").waitFor({ state: "attached" });

    // Then the original file's mark is saved
    await expect.poll(() => viewedOnGitHub(biff, "src/reviews.ts")).toBe(true);
  });

  test("retrying a failed sync sends the saved Reviewed value to GitHub", async ({
    page,
    biff,
  }) => {
    // Given a saved local completion whose GitHub sync failed
    await createPullRequest(biff);
    const failure = await rejectViewed(biff);
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "File reviewed", exact: true }).click();
    await activityFailure(page);
    // And GitHub accepts updates again
    await biff.fakes.githubFailures.delete.mutate(failure);

    // When the user retries the sync
    await retryInActivity(page);

    // Then GitHub catches up with Biff's saved completion
    await expect.poll(() => viewedOnGitHub(biff, "src/reviews.ts")).toBe(true);
  });

  test("opening a PR skips files already reviewed", async ({ page, biff }) => {
    // Given the first file is already reviewed in Biff
    await createPullRequest(biff);
    await approveFile(biff, "src/reviews.ts");

    // When opening the PR
    await page.goto("/pr/example/project/12");

    // Then the first file with unreviewed hunks is selected
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
  });

  test("opening a working copy without a file suffix skips reviewed files", async ({
    page,
    biff,
  }) => {
    // Given the first file is reviewed locally
    await biff.fakes.workingCopies.create.mutate({ id: "project", files: demoFiles });
    await page.goto("/workspaces/project");
    await page.getByRole("button", { name: "File reviewed", exact: true }).click();
    await viewedFile(page, "src/reviews.ts").waitFor({ state: "attached" });
    // And the reader last visited a later file
    await page.keyboard.press("l");
    await page.keyboard.press("l");
    await expect(page.getByLabel("Current file")).toHaveText("settings.json");

    // When reopening the working-copy review without a file selection
    await page.goto("/workspaces/project");

    // Then the first file with unreviewed hunks is selected
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
  });

  test("Biff ignores a file's Viewed mark on github.com", async ({ page, biff }) => {
    // Given the first file is marked viewed on github.com but has no Biff progress
    await createPullRequest(biff);
    await biff.fakes.pullRequests.update.mutate({ alias, viewed: { "src/reviews.ts": true } });

    // When opening the PR
    await page.goto("/pr/example/project/12");

    // Then Biff starts at that file, because it never imports GitHub's marks
    await expect(page.getByLabel("Current file")).toHaveText("reviews.ts");
  });
});

const alias = "example/project/12";
const pr = { repo: "example/project", number: 12 };

/** `demo.diff`, whose files are `src/reviews.ts`, `schema/review.graphql` and `settings.json`. */
const demoFiles = filesFromPatch(
  readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8"),
);

/** Open my PR 12, "Improve the viewer", whose one commit changes the demo files. */
async function createPullRequest(biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "Improve the viewer",
    author: "reviewer",
    files: demoFiles,
  });
}

/** Make GitHub reject every Viewed update until the returned failure is deleted. */
async function rejectViewed(biff: Biff): Promise<{ id: number }> {
  return biff.fakes.githubFailures.create.mutate({
    method: "setFileViewed",
    message: "GitHub rejected this Viewed update",
  });
}

/** GitHub's Viewed checkbox for one of PR 12's files; undefined until someone sets it. */
async function viewedOnGitHub(biff: Biff, path: string): Promise<boolean | undefined> {
  return (await biff.fakes.pullRequests.read.query({ alias })).viewed[path];
}

/**
 * Approve every hunk in one file at PR 12's head, as pressing Space through it does.
 *
 * This save completes the file, so the server also marks it viewed on GitHub.
 */
async function approveFile(biff: Biff, path: string): Promise<void> {
  // The server only pushes Viewed marks once it has classified the PR's diff.
  await biff.api.pr.openDiff.query({ pr });
  await expect
    .poll(async () => (await biff.api.review.reconciliation.query({ review: pr })).state)
    .toBe("ready");

  const github = await biff.fakes.pullRequests.read.query({ alias });
  const files = parsePatchFiles(github.patch, undefined, true).flatMap((entry) => entry.files);
  const hunks = (await identifyHunks(files)).filter((hunk) => hunk.path === path);
  await biff.api.review.saveApprovals.mutate({
    review: pr,
    head: github.activity.head,
    changes: hunks.map((hunk) => ({
      identity: {
        path: hunk.path,
        hash: hunk.hash,
        oldLine: hunk.oldLine,
        newLine: hunk.newLine,
        duplicate: hunk.duplicate,
      },
      reviewed: true,
    })),
  });
}

/** Read the rail's reviewed styling for either the current file or a neighboring file. */
function viewedFile(page: Page, path: string) {
  return page
    .locator(".file-tile")
    .filter({ has: page.getByTitle(path, { exact: true }) })
    .locator(".viewed-file");
}

/** Background failures report in Activity, which keeps its entries in the DOM while the panel is closed. */
function activityFailure(page: Page) {
  return page.locator(".activity-panel .activity-failure").first().waitFor({ state: "attached" });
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
