import { expect, test } from "../../support/server";
import { alias, requestMyReview, syncInbox } from "../../support/inbox";

test.describe("Personal PR inbox", () => {
  test("Shipped lists PRs that merged while they requested my review", async ({ page, biff }) => {
    // Given a PR that requested my review and merged
    await requestMyReview(biff, 1, "First PR");
    await syncInbox(biff);
    await biff.fakes.pullRequests.update.mutate({ alias: alias(1), state: "MERGED" });
    // And a PR that still requests my review
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review?author=all");
    // When the reader selects Shipped
    await page.getByRole("link", { name: "Shipped 1", exact: true }).click();
    // Then only the merged PR is listed
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR"]);
  });

  test("a Shipped PR says what I missed and when it merged", async ({ page, biff }) => {
    // Given a PR that requested my review and merged
    await requestMyReview(biff, 1, "First PR");
    await syncInbox(biff);
    await biff.fakes.pullRequests.update.mutate({ alias: alias(1), state: "MERGED" });
    await syncInbox(biff);
    // When the Shipped filter opens
    await page.goto("/needs-review?filter=shipped");
    // Then the row says I didn't review it before it merged
    await expect(
      page.locator('[data-pr-id="example/repo/1"] .inbox-badges > span').first(),
    ).toHaveText("Shipped without your review · merged just now");
  });
});
