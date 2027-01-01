import type { InboxStatus } from "../../../../src/shared/prs/inbox/inbox";
import { activity } from "../../fixtures/activity";
import { expect, test } from "../../support/server";
import { alias, openMyPullRequest, openTheirPullRequest, syncInbox } from "../../support/inbox";
import { holdRequests, recordRequests } from "../../support/requests";

test.describe("Personal PR inbox", () => {
  test("refreshes update badges without moving focused rows", async ({ page, biff }) => {
    // Given focus on the second PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.keyboard.press("j");

    // When two people comment on different lines of it, and Biff's next poll reads their comments
    for (const [author, path] of [
      ["alice", "a.ts"],
      ["bob", "b.ts"],
    ])
      await biff.fakes.comments.create.mutate({ alias: alias(2), author, body: "Hmm", path });
    await biff.api.inbox.refresh.mutate({ tab: "authored" });
    await page.getByRole("button", { name: "2 unread threads on PR 2", exact: true }).waitFor();

    // Then the rows retain their order during keyboard navigation
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });

  test("a failed refresh leaves cached PRs usable", async ({ page, biff }) => {
    // Given cached PRs already on screen
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();

    // When a background refresh reports an outage
    await biff.fakes.githubFailures.create.mutate({
      method: "searchPullRequests",
      message: "GitHub unavailable",
    });
    await biff.api.inbox.refresh.mutate({ tab: "authored" });
    await activity(page, /Activity: .*attention/).waitFor();

    // Then the cached queue remains visible
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });

  test("returning focus reads the local queue without forcing GitHub refresh", async ({
    page,
    biff,
  }) => {
    // Given an already loaded dashboard
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    const reads: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path.includes("inbox.list")) reads.push("queue");
      if (path.includes("inbox.refresh")) reads.push("refresh");
    });
    // When focus repeatedly returns to the tab
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    await expect.poll(() => reads.length).toBeGreaterThanOrEqual(2);
    // Then focus uses local reads instead of bypassing the backend refresh deadline
    expect(reads.every((read) => read === "queue")).toEqual(true);
  });

  test("the inbox doesn't poll again while it waits for a slow answer", async ({ page }) => {
    // Given an inbox whose first read is still waiting for its answer
    await page.clock.install();
    const reads = recordRequests(page, "inbox.list");
    const held = await holdRequests(page, "inbox.list");
    await page.goto("/prs");
    await held.waitForHeld(1);
    // When several polls come due
    await page.clock.runFor(10_000);
    // Then the browser has still sent only the first read
    expect(reads).toEqual([{ tab: "authored", archived: false }]);
  });

  test("the inbox keeps polling after a slow answer arrives", async ({ page, biff }) => {
    // Given an inbox whose first read is still waiting for its answer
    await page.clock.install();
    await syncInbox(biff);
    const held = await holdRequests(page, "inbox.list");
    await page.goto("/prs");
    await held.waitForHeld(1);
    // And several polls came due meanwhile
    await page.clock.runFor(10_000);
    // And the answer arrives
    await held.release();
    await page.getByText("No PRs in this view.", { exact: true }).waitFor();
    // When Biff finds a new PR
    await openMyPullRequest(biff, 1, "First PR");
    await syncInbox(biff);
    // Then a later poll shows it
    await page.clock.runFor(3_000);
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeVisible();
  });

  test("the inbox keeps polling when the server answers a newer read before an older one", async ({
    page,
    biff,
  }) => {
    // Given an inbox whose first read is still waiting for its answer
    await page.clock.install();
    await syncInbox(biff);
    let reads = 0;
    const stalled = await holdRequests(page, "inbox.list", () => ++reads === 1);
    await page.goto("/prs");
    await stalled.waitForHeld(1);
    // And the reader returns to the tab, so the browser reads the list again and gets an answer
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByText("No PRs in this view.", { exact: true }).waitFor();
    // When Biff finds a new PR
    await openMyPullRequest(biff, 1, "First PR");
    await syncInbox(biff);
    // Then a later poll shows it
    await page.clock.runFor(3_000);
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeVisible();
  });

  test("a sync that changes no PR doesn't download the list again", async ({ page, biff }) => {
    // Given a loaded inbox
    await openMyPullRequest(biff, 1, "First PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    // And Biff synced with GitHub, which had no changes
    await syncInbox(biff);
    const synced = await biff.api.inbox.list.query({ tab: "authored" });
    // When the browser polls after that sync
    let answer: unknown;
    await page.waitForResponse(async (response) => {
      if (!response.url().includes("/inbox.list")) return false;
      answer = (await response.json()).result.data;
      return (answer as InboxStatus).updatedAt === synced.updatedAt;
    });
    // Then the answer has the new sync time but no PRs
    expect(answer).toEqual({
      version: synced.version,
      updatedAt: synced.updatedAt,
      refreshing: false,
    });
  });

  test("a sync error clears after a successful sync without PR changes", async ({ page, biff }) => {
    // Given a loaded inbox
    await openMyPullRequest(biff, 1, "First PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    // And the page reports a failed sync
    const outage = await biff.fakes.githubFailures.create.mutate({
      method: "searchPullRequests",
      message: "GitHub unavailable",
    });
    await biff.api.inbox.refresh.mutate({ tab: "authored" });
    await activity(page, /Activity: .*attention/).waitFor();
    // When GitHub recovers and Biff syncs again
    await biff.fakes.githubFailures.delete.mutate({ id: outage.id });
    await syncInbox(biff);
    // Then the page stops reporting the error
    await expect(activity(page, /Activity: .*attention/)).toHaveCount(0);
  });

  test("the URL box opens a PR after registering it with the inbox", async ({ page, biff }) => {
    // Given the dashboard's manual recovery form, and a PR that changes reviews.ts
    await openTheirPullRequest(biff, 12, "Reviews", {
      files: { "reviews.ts": { before: "old\n", after: "new\n" } },
    });
    await page.goto("/prs");
    await page.getByLabel("GitHub PR URL").fill("https://github.com/example/repo/pull/12");

    // When the reader registers and opens the PR
    await page.getByRole("button", { name: "Open PR", exact: true }).click();

    // Then the form reaches the requested review
    await expect(page).toHaveURL("/pr/example/repo/12/f/reviews.ts");
  });

  test("failed URL recovery keeps the error available for retry", async ({ page, biff }) => {
    // Given a PR lookup that GitHub cannot complete
    await openTheirPullRequest(biff, 12, "Reviews");
    await biff.fakes.githubFailures.create.mutate({
      method: "trackedPullRequests",
      message: "GitHub unavailable",
    });
    await page.goto("/prs");
    await page.getByLabel("GitHub PR URL").fill("https://github.com/example/repo/pull/12");

    // When registration fails
    await page.getByRole("button", { name: "Open PR", exact: true }).click();

    // Then Activity reports the failure with a Retry action instead of navigating away
    await expect(
      page.locator(".activity-panel .activity-entry").filter({ hasText: "Open PR from URL" }),
    ).toHaveText("Open PR from URLGitHub unavailableRetry");
  });
});
