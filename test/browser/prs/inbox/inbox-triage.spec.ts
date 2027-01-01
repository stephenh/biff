import { activity } from "../../fixtures/activity";
import { holdRequests } from "../../support/requests";
import { expect, test } from "../../support/server";
import { daysAgo, openMyPullRequest, syncInbox, track, triage } from "../../support/inbox";

test.describe("Personal PR inbox", () => {
  test("Archive hides a PR until the Archived filter is selected", async ({ page, biff }) => {
    // Given the first PR's action menu
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByLabel("Actions for PR 1", { exact: true }).click();

    // When the reader archives it and selects Archived
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor({ state: "hidden" });
    await page.getByRole("link", { name: "Archived", exact: true }).click();

    // Then only the archived PR is listed
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR"]);
  });

  test("undo restores an archived PR", async ({ page, biff }) => {
    // Given an archived PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor({ state: "hidden" });

    // When the reader undoes that action
    await page.getByRole("button", { name: "Undo", exact: true }).click();

    // Then the PR is visible again
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeVisible();
  });

  test("undo shows an archived PR at once, even after the inbox reloads without it", async ({
    page,
    biff,
  }) => {
    // Given an archived PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    const reloaded = page.waitForResponse(
      async (response) =>
        response.url().includes("/inbox.list") &&
        (await response.json()).result.data.prs?.every((pr: { number: number }) => pr.number !== 1),
    );
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    // And the browser's list no longer has the PR
    await reloaded;
    // And the test holds the undo's save, so a reload can't bring the PR back
    await holdRequests(page, "inbox.triage");
    // When the reader undoes the archive
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    // Then the PR is visible again before the undo saves
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeVisible();
  });

  test("snoozing with s focuses the next PR", async ({ page, biff }) => {
    // Given focus on the first PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();

    // When the reader snoozes it
    await page.keyboard.press("s");

    // Then triage continues on the second PR
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
  });

  test("u no longer marks the focused PR unread", async ({ page, biff }) => {
    // Given an outstanding review without unread replies
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();

    // When the reader presses the removed shortcut
    await page.keyboard.press("u");

    // Then message unread state is unaffected
    await expect(page.locator(".unread-thread-trigger")).toHaveCount(0);
  });

  test("S unsnoozes the focused PR", async ({ page, biff }) => {
    // Given a focused snoozed PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await triage(biff, 1, { action: "snooze" });
    await page.goto("/prs?filter=snoozed");
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeFocused();
    // When the reader toggles snooze off
    await page.keyboard.press("Shift+s");
    // Then it leaves the snoozed queue
    await expect(page.getByRole("link", { name: "Snoozed 0", exact: true })).toBeVisible();
  });

  test("A archives the focused PR", async ({ page, biff }) => {
    // Given focus on the first active PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeFocused();
    // When the reader archives it
    await page.keyboard.press("Shift+a");
    // Then Archived lists the PR
    await page.getByRole("link", { name: "Archived", exact: true }).click();
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR"]);
  });

  test("a restores the focused archived PR", async ({ page, biff }) => {
    // Given a focused archived PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await triage(biff, 1, { action: "archive" });
    await page.goto("/prs?filter=archived");
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeFocused();
    // When the reader restores it
    await page.keyboard.press("a");
    // Then it leaves the archived queue
    await expect(page.getByRole("link", { name: "Archived 0", exact: true })).toBeVisible();
  });

  test("archived PRs are excluded from the active inbox", async ({ page, biff }) => {
    // Given one PR that merged eight days ago, which the inbox archived by itself
    await openMyPullRequest(biff, 1, "First PR", { state: "MERGED", closedAt: daysAgo(8) });
    await track(biff, 1);
    // And one active PR
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);

    // When the default inbox opens
    await page.goto("/prs");

    // Then only active work is listed
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR"]);
  });

  test("archived history can be searched using the existing PR filter", async ({ page, biff }) => {
    // Given two PRs that merged eight days ago, which the inbox archived by itself
    for (const [number, title] of [
      [1, "First PR"],
      [2, "Second PR"],
    ] as const) {
      await openMyPullRequest(biff, number, title, { state: "MERGED", closedAt: daysAgo(8) });
      await track(biff, number);
    }
    await syncInbox(biff);
    await page.goto("/prs");

    // When the reader opens Archived and searches by title
    await page.getByRole("link", { name: "Archived", exact: true }).click();
    await page.getByLabel("Filter PRs").fill("Second");

    // Then the matching historical review remains available
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR"]);
  });

  test("All includes read history, snoozed PRs, and archives", async ({ page, biff }) => {
    // Given archived and snoozed PRs with no active Todo rows
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await triage(biff, 1, { action: "archive" });
    await triage(biff, 2, { action: "snooze" });

    // When viewing All
    await page.goto("/prs?filter=all");

    // Then both saved PRs remain accessible
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });

  test("an archive saves in the background while another PR remains usable", async ({
    page,
    biff,
  }) => {
    // Given an archive request held on its way to the server
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await holdRequests(page, "inbox.triage");
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).focus();

    // When archiving before the response arrives
    const sent = page.waitForRequest((request) => request.url().includes("/inbox.triage"));
    await page.keyboard.press("a");
    await sent;

    // Then the next PR is immediately ready for triage
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
  });

  test("failed archive restores the row and retries from a different filter", async ({
    page,
    biff,
  }) => {
    // Given an archive request that will fail after navigation
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    const held = await holdRequests(page, "inbox.triage");
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).focus();

    // When archive fails while viewing All, then Retry succeeds
    await page.keyboard.press("a");
    await page.getByRole("link", { name: "All", exact: true }).click();
    await held.waitForHeld(1);
    await held.fail("Archive unavailable");
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    await expect(page.getByRole("link", { name: "Todo 2", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the archive is retained after retry
    await expect(page.getByRole("link", { name: "Archived 1", exact: true })).toBeVisible();
  });

  test("archive then restore sends writes in order and retains the latest intent", async ({
    page,
    biff,
  }) => {
    // Given held archive writes and an All view where the row remains accessible
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    const held = await holdRequests(page, "inbox.triage");
    await page.goto("/prs?filter=all");
    await page.getByRole("link", { name: "First PR", exact: true }).focus();

    // When reversing the archive before its response
    await page.keyboard.press("a");
    await page.keyboard.press("a");
    await expect(page.getByRole("link", { name: "Archived 0", exact: true })).toBeVisible();
    await held.waitForHeld(2);
    await held.release();

    // Then the server receives the archive followed by the latest restore, and keeps the restore
    const list = await biff.api.inbox.list.query({ tab: "authored" });
    expect(list).toMatchObject({
      prs: [
        { number: 1, personal: { archived: false } },
        { number: 2, personal: { archived: false } },
      ],
    });
  });

  test("the archive toast disappears after five seconds", async ({ page, biff }) => {
    // Given an acknowledged archive action
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.clock.install();
    await page.goto("/prs");
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    await page.getByRole("button", { name: "Undo", exact: true }).waitFor();

    // When the toast's five seconds pass
    await page.clock.fastForward(5_000);

    // Then the notification disappears
    await expect(page.locator(".inbox-notice")).toHaveCount(0);
  });
});
