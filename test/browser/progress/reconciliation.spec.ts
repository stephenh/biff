import type { Page } from "@playwright/test";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { activity } from "../fixtures/activity";
import { holdRequests } from "../support/requests";
import { expect, test } from "../support/server";

test.describe("Review reconciliation", () => {
  test("a PR approves a file while the server is still classifying another", async ({
    page,
    biff,
  }) => {
    // Given a PR that changes two files
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    // And GitHub is slow to send the second file, so the server is still classifying it
    await biff.fakes.githubHolds.create.mutate({ method: "contents", argument: "second.ts" });

    // When the reader opens the PR at its first file
    await page.goto("/pr/example/repo/1");
    await expect(page.locator("[data-line]").first()).toBeVisible();

    // Then the reader can mark it reviewed without waiting for the server's job
    await expect(page.getByLabel("File reviewed", { exact: true })).toBeEnabled();
  });

  test("a PR stops polling once the server finishes", async ({ page, biff }) => {
    // Given a PR that changes two files
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    // And the server's job is still running, because GitHub is slow to send the second file
    const hold = await biff.fakes.githubHolds.create.mutate({
      method: "contents",
      argument: "second.ts",
    });
    const polls = watchReconciliationPolls(page);
    // And the page's timers run only when the test moves its clock
    await page.clock.install();
    await page.goto("/pr/example/repo/1");
    await expect(page.locator("[data-line]").first()).toBeVisible();

    // When GitHub answers, and polls run until one sees the finished job
    await biff.fakes.githubHolds.delete.mutate(hold);
    // The slowest poll interval is 2s, so each step lets one more poll run.
    await expect
      .poll(async () => {
        await page.clock.runFor(2000);
        return polls.ready;
      })
      .toEqual(true);
    const completedPolls = polls.count;
    // And the reader stays on the page for another minute
    await page.clock.runFor(60_000);

    // Then no further reconciliation polling occurs
    expect(polls.count).toEqual(completedPolls);
  });

  test("a failed server job still shows the diff", async ({ page, biff }) => {
    // Given a PR that changes two files
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    // And GitHub fails to send the second file, so the server's job fails
    await biff.fakes.githubFailures.create.mutate({
      method: "contents",
      argument: "second.ts",
      message: "Source unavailable",
    });

    // When the reader opens the review
    await page.goto("/pr/example/repo/1");

    // Then the current diff is visible while the failure waits in Activity
    await expect(page.locator("[data-line]").first()).toBeVisible();
  });

  test("failed server jobs retry without reopening the review", async ({ page, biff }) => {
    // Given a PR that changes two files
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    // And GitHub fails to send the second file, so the server's job fails
    const failure = await biff.fakes.githubFailures.create.mutate({
      method: "contents",
      argument: "second.ts",
      message: "Source unavailable",
    });
    await page.goto("/pr/example/repo/1");
    await activity(page, /Activity: .*attention/).click();
    // And GitHub recovers
    await biff.fakes.githubFailures.delete.mutate(failure);

    // When the reader retries the job from Activity
    await preparingFiles(page).getByRole("button", { name: "Retry", exact: true }).click();

    // Then the job no longer needs attention
    await expect(preparingFiles(page).locator(".activity-failure")).toHaveCount(0);
  });

  test("a different comparison cannot unlock the displayed file", async ({ page, biff }) => {
    // Given a PR that changes one file
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      files: { "first.ts": oneLineChange() },
    });
    // And the reader's first status check is held while the PR loads
    const held = await holdRequests(page, "review.reconciliation");
    await page.goto("/pr/example/repo/1");
    await page.waitForRequest((request) => request.url().includes("/review.reconciliation"));
    // And meanwhile a push arrives, and another reader opens the PR at its new head
    await biff.fakes.pushes.create.mutate({
      alias: "example/repo/1",
      files: { "first.ts": { before: "old\n", after: "newer\n" } },
    });
    await biff.api.pr.openDiff.query({ pr: { repo: "example/repo", number: 1 } });

    // When the older displayed comparison's status check answers
    await held.release();

    // Then the viewer asks for a refresh instead of treating the stale diff as ready
    await activity(page, /Activity: .*attention/).click();
    await expect(page.locator(".activity-failure")).toHaveText(
      "This review comparison changed. Refresh the page to load the latest diff.",
    );
    await expect(page.locator("[data-line]")).toHaveCount(0);
  });

  test("a local review has no server job to poll", async ({ page, biff }) => {
    // Given a local review, whose hunks the server records before answering
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    const polls = watchReconciliationPolls(page);

    // When the reader opens it
    await page.goto("/workspaces/fixture");
    await expect(page.locator("[data-line]").first()).toBeVisible();

    // Then the viewer never asks for reconciliation status
    expect(polls.count).toEqual(0);
  });
});

/** A one-line file whose only line changes from `old` to `new`; classification reads its source. */
function oneLineChange(): FileChange {
  return { before: "old\n", after: "new\n" };
}

/** The Activity entry for the server's job, labeled such as "Prepare review files · 1/2 ready". */
function preparingFiles(page: Page) {
  return page.locator(".activity-entry").filter({ hasText: "Prepare review files" });
}

/** Count the page's reconciliation status requests from now on, and note when one reports the job ready. */
function watchReconciliationPolls(page: Page): { count: number; ready: boolean } {
  const polls = { count: 0, ready: false };
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/trpc/review.reconciliation") polls.count++;
  });
  page.on("response", async (response) => {
    if (new URL(response.url()).pathname !== "/api/trpc/review.reconciliation") return;
    if ((await response.text()).includes('"state":"ready"')) polls.ready = true;
  });
  return polls;
}
