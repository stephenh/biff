import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { activity } from "../fixtures/activity";
import { failRequests, holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Activity", () => {
  test("successful reads return to idle without claiming a save", async ({ page }) => {
    // Given a held initial working-copy lookup
    const held = await holdRequests(page, "workingCopies.list");
    await page.goto("/workspaces");
    const indicator = page.locator(".shell-nav > .activity-slot");
    await expect(indicator).toHaveAttribute("data-activity-state", "loading");

    // When the read completes
    await held.release();

    // Then completion is idle, not a saved-write receipt
    await expect(indicator).toHaveAttribute("data-activity-state", "idle");
  });

  test("a refresh leaves its loaded content available", async ({ page, biff }) => {
    // Given working copies already loaded and a held refresh
    await addWorkingCopy(biff);
    await page.goto("/workspaces");
    await page.getByRole("link", { name: "Fixture", exact: true }).waitFor();
    await holdRequests(page, "workingCopies.list");

    // When the reader refreshes the list
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await activity(page, "Activity: Loading (1)").waitFor();

    // Then the previous snapshot remains usable
    await expect(page.getByRole("link", { name: "Fixture", exact: true })).toBeVisible();
  });

  test("a foreground failure after navigation retains a working retry", async ({ page, biff }) => {
    // Given a Git repository, and a held registration request
    const path = mkdtempSync(join(tmpdir(), "biff-activity-"));
    execFileSync("git", ["init", "--quiet", path]);
    const held = await holdRequests(page, "workingCopies.add");
    await page.goto("/workspaces");
    await page.getByRole("textbox", { name: "Working copy path", exact: true }).fill(path);
    const sent = page.waitForRequest((request) => request.url().includes("/workingCopies.add"));
    await page.getByRole("button", { name: "Add working copy", exact: true }).click();
    await sent;
    // And the request fails after the owner unmounts
    await page.getByRole("link", { name: "My PRs", exact: true }).click();
    await held.fail("Registration unavailable");
    await activity(page, "Activity: 1 operation needs attention").click();
    await page.getByText("Registration unavailable", { exact: true }).waitFor();

    // When the reader retries from the shell
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the original path is persisted despite its form having unmounted
    await expect
      .poll(async () => (await biff.api.workingCopies.list.query()).map((copy) => copy.name))
      .toEqual([basename(path)]);
  });

  test("routine inbox polls do not animate the activity slot", async ({ page, biff }) => {
    // Given an inbox whose initial snapshot has loaded
    for (const tab of ["authored", "requested"] as const) {
      await biff.api.inbox.refresh.mutate({ tab });
      await expect
        .poll(async () => (await biff.api.inbox.list.query({ tab })).refreshing)
        .toBe(false);
    }
    let polls = 0;
    page.on("request", (request) => {
      if (request.url().includes("/inbox.list")) polls++;
    });
    await page.goto("/prs");
    const indicator = page.locator(".shell-nav > .activity-slot");
    await expect(indicator).toHaveAttribute("data-activity-state", "idle");

    // When another routine snapshot is fetched
    await expect.poll(() => polls).toBeGreaterThan(1);

    // Then background polling stays quiet
    await expect(indicator).toHaveAttribute("data-activity-state", "idle");
  });

  test("a failed load names what it loads and which PR", async ({ page, biff }) => {
    // Given a PR whose follow-ups cannot be read
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      files: { "a.ts": { before: "old\n", after: "new\n" } },
    });
    await failRequests(page, "review.followUps", "Follow-ups unavailable");
    await page.goto("/pr/example/repo/1");

    // When the reader opens Activity
    await activity(page, "Activity: 1 operation needs attention").click();

    // Then the failure names the resource and its PR
    await expect(
      page.getByText("Load follow-ups · example/repo #1", { exact: true }),
    ).toBeVisible();
  });

  test("forgetting a working copy removes its card before the server answers", async ({
    page,
    biff,
  }) => {
    // Given a registered working copy
    await addWorkingCopy(biff);
    await page.goto("/workspaces");
    // And the server holds the removal
    await holdRequests(page, "workingCopies.remove");

    // When the reader forgets it
    await page.getByRole("button", { name: "Forget", exact: true }).click();

    // Then its card is gone while the request is still pending
    await expect(page.getByRole("link", { name: "Fixture", exact: true })).toHaveCount(0);
  });

  test("a failed forget shows the working copy again", async ({ page, biff }) => {
    // Given a registered working copy
    await addWorkingCopy(biff);
    await page.goto("/workspaces");
    // And the server rejects removing it
    await failRequests(page, "workingCopies.remove", "Removal unavailable");

    // When the reader forgets it
    await page.getByRole("button", { name: "Forget", exact: true }).click();
    await activity(page, "Activity: 1 operation needs attention").waitFor();

    // Then the reloaded list shows the card again
    await expect(page.getByRole("link", { name: "Fixture", exact: true })).toBeVisible();
  });

  test("Retry completes a failed forget", async ({ page, biff }) => {
    // Given a registered working copy whose first removal fails
    await addWorkingCopy(biff);
    await page.goto("/workspaces");
    const failing = await failRequests(page, "workingCopies.remove", "Removal unavailable");
    await page.getByRole("button", { name: "Forget", exact: true }).click();
    await activity(page, "Activity: 1 operation needs attention").waitFor();
    await failing.stop();

    // When the reader retries from Activity
    await activity(page, "Activity: 1 operation needs attention").click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the server no longer has the working copy
    await expect.poll(async () => await biff.api.workingCopies.list.query()).toEqual([]);
  });
});

/** Register the `fixture` working copy, named Fixture, which changes nothing. */
async function addWorkingCopy(biff: Biff): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({ id: "fixture", name: "Fixture", files: {} });
}
