import { expect, test } from "../../support/server";
import {
  alias,
  daysAgo,
  openTheirPullRequest,
  requestMyReview,
  syncInbox,
  track,
  triage,
  pushAfterMyApproval,
  handBackToAuthor,
  replyToMyComment,
} from "../../support/inbox";

test.describe("Personal PR inbox", () => {
  test("a re-requested review returns to Todo on the next inbox poll", async ({ page, biff }) => {
    // Given an acknowledged archive whose saved state has reached the browser
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review?filter=todo");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    const saved = page.waitForResponse(
      async (response) =>
        response.url().includes("/api/trpc/inbox.list") &&
        (await response.json()).result.data.prs?.every((pr: { number: number }) => pr.number !== 1),
    );
    await page.getByRole("link", { name: "First PR", exact: true }).focus();
    await page.keyboard.press("a");
    await saved;
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor({ state: "hidden" });

    // When GitHub requests my review again, and Biff's next poll sees the new request
    await biff.fakes.pullRequests.update.mutate({ alias: alias(1), reviewRequested: true });
    await biff.api.inbox.refresh.mutate({ tab: "requested" });

    // Then polling returns the review without a manual refresh or navigation
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeVisible();
  });

  test("new changes alone return a previously approved PR to Todo", async ({ page, biff }) => {
    // Given no outstanding request, messages, or follow-ups
    // And a push of new code after my approval
    await pushAfterMyApproval(biff);
    await syncInbox(biff);

    // When Needs Review opens
    await page.goto("/needs-review");

    // Then the Todo row explains the new work while retaining my approval
    await expect(
      page.locator('[data-pr-id="example/repo/1"] .inbox-badges > span').first(),
    ).toHaveText("New changes · you previously approved · Approved by @reviewer");
  });

  test("acknowledged new changes stay out of Todo after the inbox reloads", async ({
    page,
    biff,
  }) => {
    // Given new changes as the PR's only Todo reason
    await pushAfterMyApproval(biff);
    await syncInbox(biff);
    await page.goto("/needs-review");
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "PR overview", exact: true }).click();

    // When acknowledgment succeeds, the overview closes, and the inbox reloads
    await page.getByRole("button", { name: "Mark Reviewed", exact: true }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Activity: Saved", exact: true })
      .waitFor();
    const refreshed = page.waitForResponse((response) =>
      response.url().includes("/api/trpc/inbox.list"),
    );
    await page.keyboard.press("Escape");
    await refreshed;

    // Then the reloaded queue keeps the acknowledged PR out of Todo
    await expect(page.locator('[data-pr-id="example/repo/1"]')).toHaveCount(0);
  });

  test("Waiting lists author handoffs separately from Todo", async ({ page, biff }) => {
    // Given a reviewed PR handed back to its author three days ago
    await handBackToAuthor(biff, 1, "First PR", daysAgo(3));
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review?author=all");
    // When the reader selects Waiting
    await page.getByRole("link", { name: "Waiting 1", exact: true }).click();
    // Then only the author's outstanding work is listed
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR"]);
  });

  test("Waiting shows the age of my review rather than recent PR activity", async ({
    page,
    biff,
  }) => {
    // Given a handoff three days ago, on a PR that GitHub says was updated just now
    await handBackToAuthor(biff, 1, "First PR", daysAgo(3));
    await syncInbox(biff);
    // When the Waiting filter opens
    await page.goto("/needs-review?filter=waiting");
    // Then incidental PR updates do not hide the stalled handoff
    await expect(
      page.locator('[data-pr-id="example/repo/1"] .inbox-badges > span').first(),
    ).toHaveText("Waiting on author · reviewed 3d ago");
  });

  test("unread replies can put a Waiting PR in Todo without ending the handoff", async ({
    page,
    biff,
  }) => {
    // Given a waiting PR with a new reply in my conversation
    await handBackToAuthor(biff, 1, "First PR", daysAgo(3));
    await replyToMyComment(biff, 1);
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review?filter=waiting");
    // When the reader checks Todo
    await page.getByRole("link", { name: "Todo 2", exact: true }).click();
    // Then the row says the unread reply is why it's in Todo, while the author still owns the changes
    await expect(
      page.locator('[data-pr-id="example/repo/1"] .inbox-badges > span').first(),
    ).toHaveText("Waiting on author · reviewed 3d ago · 1 unread thread");
  });

  test("a fresh review request moves a waiting PR back to Todo on polling", async ({
    page,
    biff,
  }) => {
    // Given an author handoff displayed in Waiting
    await handBackToAuthor(biff, 1, "First PR", daysAgo(3));
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review?filter=waiting");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    // When GitHub requests my review again without new code, and Biff's next poll sees it
    await biff.fakes.pullRequests.update.mutate({ alias: alias(1), reviewRequested: true });
    await biff.api.inbox.refresh.mutate({ tab: "requested" });
    await page.getByRole("link", { name: "Waiting 0", exact: true }).waitFor();
    await page.getByRole("link", { name: "Todo 2", exact: true }).click();
    // Then the PR is ready for another review without a page reload
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeVisible();
  });

  test("snoozed and archived handoffs are excluded from Waiting", async ({ page, biff }) => {
    // Given two author handoffs hidden by personal choices
    await handBackToAuthor(biff, 1, "First PR", daysAgo(3));
    await handBackToAuthor(biff, 2, "Second PR", daysAgo(3));
    await syncInbox(biff);
    // And one PR is snoozed while the other is archived
    await triage(biff, 1, { action: "snooze" });
    await triage(biff, 2, { action: "archive" });
    // When the Waiting filter opens
    await page.goto("/needs-review?filter=waiting");
    // Then neither handoff overrides those choices
    await expect(page.locator(".pr-list .card-title")).toHaveCount(0);
  });

  test("unread discussion still appears in Todo with its thread badge", async ({ page, biff }) => {
    // Given a PR whose only work is an unread reply
    await openTheirPullRequest(biff, 1, "First PR");
    await replyToMyComment(biff, 1);
    await track(biff, 1);
    await syncInbox(biff);
    // When the default review queue opens
    await page.goto("/needs-review");
    // Then removing the filter does not remove the row or its conversation shortcut
    await expect(
      page.getByRole("button", { name: "1 unread threads on PR 1", exact: true }),
    ).toBeVisible();
  });
});
