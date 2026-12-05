import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import type { ReconciliationStatus } from "../../../src/shared/progress/reconciliation";
import { localReviewFixture, fakeApi, prReviewFixture, serveContents } from "../fixtures/fakeApi";
import { activity } from "../fixtures/activity";

test.describe("Review reconciliation", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  let status: ReconciliationStatus;
  let polls: number;
  let browser: Browser;
  let page: Page;

  test.beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    });
  });
  test.afterAll(async () => {
    await browser.close();
  });
  test.afterEach(async () => {
    await page.close();
  });
  test.beforeEach(async () => {
    page = await browser.newPage({ baseURL: "http://127.0.0.1:5173" });
    polls = 0;
    status = {
      head,
      base,
      state: "running",
      files: { "first.txt": "ready", "second.txt": "running" },
    };
    const patch = ["first.txt", "second.txt"]
      .map(
        (path) =>
          `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
      )
      .join("");
    await page.route("**/api/**", (route) => route.fulfill({ json: [] }));
    const api = await fakeApi(page, {
      // The PR reports that the server is still reconciling its files.
      "pr.review": () =>
        prReviewFixture({
          reconciliation: true,
          pr: {
            number: 1,
            title: "Progressive fixture",
            user: { login: "author" },
            head: { sha: head },
            base: { sha: base },
          },
          patch,
        }),
      "workspaces.review": () =>
        localReviewFixture({
          selected: { commit_id: head, change_id: "qwerty", description: "Fixture" },
          base: { commit_id: base, change_id: "base", description: "Base" },
          revisions: [],
          patch,
          progressScope: "review",
        }),
      "review.reconciliation": () => {
        polls++;
        return status;
      },
      "review.retryReconciliation": () => {
        polls++;
        status = {
          ...status,
          state: "ready",
          files: { "first.txt": "ready", "second.txt": "ready" },
          error: undefined,
        };
        return status;
      },
    });
    serveContents(api, (path) => ({
      oldFile: { name: path, contents: "old\n" },
      newFile: { name: path, contents: "new\n" },
    }));
  });

  test("a PR shows and approves a file the server is still classifying", async () => {
    // Given one ready file and another the server is still classifying
    await page.goto("/pr/example/repo/1");
    await expect(page.locator("[data-line]").first()).toBeVisible();

    // When navigating to the unfinished file
    await page.getByRole("button", { name: "Open second.txt", exact: true }).click();
    await expect(page.locator("[data-line]").first()).toBeVisible();

    // Then the reader can mark it reviewed without waiting for the server
    await expect(page.getByLabel("File reviewed", { exact: true })).toBeEnabled();
  });

  test("a PR stops polling once the server finishes", async () => {
    // Given a review whose server job is still running
    await page.goto("/pr/example/repo/1");
    await expect(page.locator("[data-line]").first()).toBeVisible();

    // When the job finishes
    status = {
      ...status,
      state: "ready",
      files: { "first.txt": "ready", "second.txt": "ready" },
    };
    // The slowest poll interval is 2s, so one more poll has seen the finished job by now.
    await page.waitForTimeout(2300);
    const completedPolls = polls;
    await page.waitForTimeout(2300);

    // Then no further reconciliation polling occurs
    expect(polls).toEqual(completedPolls);
  });

  test("a failed server job still shows the diff", async () => {
    // Given a server job that failed on the current file
    status = {
      ...status,
      state: "failed",
      error: "Source unavailable",
      files: { "first.txt": "failed", "second.txt": "ready" },
    };

    // When the reader opens the review
    await page.goto("/pr/example/repo/1");

    // Then the current diff is visible while the failure waits in Activity
    await expect(page.locator("[data-line]").first()).toBeVisible();
  });

  test("failed server jobs retry without reopening the review", async () => {
    // Given a server job that failed on the current file
    status = {
      ...status,
      state: "failed",
      error: "Source unavailable",
      files: { "first.txt": "failed", "second.txt": "ready" },
    };
    await page.goto("/pr/example/repo/1");

    // When the reader retries it from Activity
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the failure no longer needs attention
    await expect(activity(page, /Activity: .*attention/)).toHaveCount(0);
  });

  test("a different comparison cannot unlock the displayed file", async () => {
    // Given a status response for a newer head
    status = { ...status, head: "c".repeat(40), state: "ready" };

    // When the older displayed comparison polls its PR
    await page.goto("/pr/example/repo/1");

    // Then the viewer asks for a refresh instead of treating the stale diff as ready
    await activity(page, /Activity: .*attention/).click();
    await expect(page.locator(".activity-failure")).toHaveText(
      "This review comparison changed. Refresh the page to load the latest diff.",
    );
    await expect(page.locator("[data-line]")).toHaveCount(0);
  });

  test("a local review has no server job to poll", async () => {
    // Given a local review, whose hunks the server records before answering
    // When the reader opens it
    await page.goto("/workspaces/fixture");
    await expect(page.locator("[data-line]").first()).toBeVisible();

    // Then the viewer never asks for reconciliation status
    expect(polls).toEqual(0);
  });
});
