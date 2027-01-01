import { expect, test } from "../../support/server";
import { openMyPullRequest, requestMyReview, syncInbox, triage } from "../../support/inbox";

test.describe("Personal PR inbox", () => {
  test("Enter in the filter focuses the first matching PR", async ({ page, biff }) => {
    // Given a review queue filtered to the second PR
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.getByLabel("Filter PRs").fill("Second");

    // When the reader presses Enter in the filter
    await page.getByLabel("Filter PRs").press("Enter");

    // Then focus moves to the first visible PR
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
  });

  test("j continues row navigation after Enter in the filter", async ({ page, biff }) => {
    // Given a filtered review queue
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.getByLabel("Filter PRs").fill("PR");

    // When the reader enters the results and moves down
    await page.getByLabel("Filter PRs").press("Enter");
    await page.keyboard.press("j");

    // Then the next matching PR has focus
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
  });

  test("Enter keeps focus in the filter when no PRs match", async ({ page, biff }) => {
    // Given a review queue with no filter matches
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.getByLabel("Filter PRs").fill("No matching PR");

    // When the reader presses Enter in the filter
    await page.getByLabel("Filter PRs").press("Enter");

    // Then the filter retains focus so the reader can change it
    await expect(page.getByLabel("Filter PRs")).toBeFocused();
  });

  test("status counts span all authors and switching status picks a matching author", async ({
    page,
    biff,
  }) => {
    // Given alice's PR and bob's PR both request my review
    await requestMyReview(biff, 1, "First PR", { author: "alice" });
    await requestMyReview(biff, 2, "Second PR", { author: "bob" });
    await syncInbox(biff);
    // And I snoozed bob's PR
    await triage(biff, 2, { action: "snooze" });
    await page.goto("/needs-review?author=alice");
    await expect(page.getByRole("link", { name: "Todo 1", exact: true })).toBeVisible();

    // When the primary status is changed to Snoozed
    await page.getByRole("link", { name: "Snoozed 1", exact: true }).click();

    // Then the secondary author list contains only the matching author
    await expect(
      page.getByRole("navigation", { name: "Review authors" }).getByRole("link"),
    ).toHaveText(["All", /^bob /]);
  });

  test("j keeps the complete final PR row in view", async ({ page, biff }) => {
    // Given a list longer than the viewport
    for (let number = 1; number <= 12; number++)
      await openMyPullRequest(biff, number, `PR ${number}`);
    await syncInbox(biff);
    await page.setViewportSize({ width: 1200, height: 600 });
    await page.goto("/prs");
    await page.locator(".pr-list .card-title").first().focus();
    // And the Geist web font has loaded. Under load it can arrive after the j presses, and its
    // metrics move the rows by a pixel, leaving the last row 99.5% visible.
    await page.evaluate(() => document.fonts.ready);

    // When moving to the last PR with j
    for (let index = 1; index < 12; index++) await page.keyboard.press("j");

    // Then the entire selected row is visible
    await expect(page.locator(".pr-card").last()).toBeInViewport({ ratio: 1 });
  });

  test("Needs Review remembers its filter, author, and search on return", async ({
    page,
    biff,
  }) => {
    // Given a selected author, status filter, and search
    await requestMyReview(biff, 1, "First PR", { author: "alice" });
    await requestMyReview(biff, 2, "Second PR", { author: "bob" });
    await syncInbox(biff);
    await page.goto("/needs-review?filter=all&author=bob");
    await page.getByLabel("Filter PRs").fill("PR");
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR"]);

    // When visiting another queue and returning without URL filters
    await page.goto("/prs");
    await page.getByLabel("Filter PRs").fill("First");
    await page.goto("/needs-review");

    // Then the Needs Review selection is restored independently of My PRs
    await expect(page.getByLabel("Filter PRs")).toHaveValue("PR");
    await expect(page.locator(".inbox-filters .active")).toHaveText("All 2");
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR"]);
  });

  test("explicit URL selections override remembered inbox filters", async ({ page, biff }) => {
    // Given a remembered All filter for Bob
    await requestMyReview(biff, 1, "First PR", { author: "alice" });
    await requestMyReview(biff, 2, "Second PR", { author: "bob" });
    await syncInbox(biff);
    await page.goto("/needs-review?filter=all&author=bob");
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR"]);

    // When opening an explicit Todo link for Alice and then returning
    await page.goto("/needs-review?filter=todo&author=alice");
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR"]);
    await page.goto("/needs-review");

    // Then the explicit selection becomes the remembered selection
    await expect(page.locator(".inbox-filters .active")).toHaveText("Todo 2");
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR"]);
  });

  test("switching to Needs Review sets its window title", async ({ page }) => {
    // Given My PRs is open
    await page.goto("/prs");

    // When navigating to Needs Review without reloading
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("link", { name: "Needs Review", exact: true })
      .click();

    // Then the window identifies the review queue
    await expect(page).toHaveTitle("Needs Review — Biff");
  });

  test("switching to My PRs sets its window title", async ({ page }) => {
    // Given Needs Review is open
    await page.goto("/needs-review");

    // When navigating to My PRs without reloading
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("link", { name: "My PRs", exact: true })
      .click();

    // Then the window identifies the authored queue
    await expect(page).toHaveTitle("My PRs — Biff");
  });

  test("the status filters fit narrow screens with the new Waiting tab", async ({ page, biff }) => {
    // Given a phone-width viewport
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.setViewportSize({ width: 390, height: 900 });
    // When the PR inbox opens
    await page.goto("/needs-review");
    // Then the entire status selector remains reachable without horizontal clipping
    await expect(page.getByRole("navigation", { name: "Inbox filters" })).toBeInViewport({
      ratio: 1,
    });
  });

  test("the inbox statuses omit the redundant Unread filter", async ({ page, biff }) => {
    // Given a populated PR inbox
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    // When the dashboard opens
    await page.goto("/needs-review");
    // Then unread discussion is not presented as a separate work queue
    await expect(
      page.getByRole("navigation", { name: "Inbox filters" }).getByRole("link"),
    ).toHaveText(["Todo 2", "Waiting 0", "Shipped 0", "Snoozed 0", "Archived", "All"]);
  });

  test("Archived and All show their counts while the reader views All", async ({ page, biff }) => {
    // Given an inbox with one PR
    await openMyPullRequest(biff, 1, "First PR");
    await syncInbox(biff);
    // When the reader views All
    await page.goto("/prs?filter=all");
    // Then every filter shows its count
    await expect(
      page.getByRole("navigation", { name: "Inbox filters" }).getByRole("link"),
    ).toHaveText(["Todo 1", "Waiting 0", "Shipped 0", "Snoozed 0", "Archived 0", "All 1"]);
  });

  test("a search in Todo can continue in All to find an archived PR", async ({ page, biff }) => {
    // Given an archived PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await triage(biff, 1, { action: "archive" });
    // And a search in Todo that doesn't find it
    await page.goto("/prs?filter=todo");
    await page.getByLabel("Filter PRs").fill("First");
    await page.getByText("No PRs in this view.", { exact: true }).waitFor();
    // When the reader searches all PRs
    await page.getByRole("link", { name: "Search all PRs, including archived" }).click();
    // Then the list has the archived PR
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR"]);
  });

  test("old Unread links fall back to Todo", async ({ page, biff }) => {
    // Given a bookmarked link to the removed filter
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    // When the reader opens it
    await page.goto("/needs-review?filter=unread");
    // Then the default work queue is selected instead of an empty or hidden filter
    await expect(page.locator(".inbox-filters .active")).toHaveText("Todo 2");
  });

  test("remembered Unread selections fall back to Todo", async ({ page, biff }) => {
    // Given an old browser preference for the removed filter
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.addInitScript(() =>
      localStorage.setItem(
        "biff:inbox-selection:requested",
        JSON.stringify({ mode: "unread", author: "all", search: "" }),
      ),
    );
    // When the reader returns without explicit URL filters
    await page.goto("/needs-review");
    // Then the preference cannot preserve the removed status
    await expect(page.locator(".inbox-filters .active")).toHaveText("Todo 2");
  });

  test("old Follow-ups links fall back to Todo", async ({ page, biff }) => {
    // Given a bookmarked link to the removed filter
    await requestMyReview(biff, 1, "First PR");
    await syncInbox(biff);
    // When the reader opens it
    await page.goto("/needs-review?filter=follow-ups");
    // Then Todo is selected, where PRs with follow-ups are listed
    await expect(page.locator(".inbox-filters .active")).toHaveText("Todo 1");
  });
});
