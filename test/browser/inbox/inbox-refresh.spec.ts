import { activity } from "../fixtures/activity";
import { expect, test } from "../support/server";
import { alias, openMyPullRequest, openTheirPullRequest, syncInbox } from "../support/inbox";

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
