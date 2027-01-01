import { expect, test } from "../../support/server";
import {
  oneChange,
  openMyPullRequest,
  requestMyReview,
  syncInbox,
  flagFirstHunk,
} from "../../support/inbox";

test.describe("Personal PR inbox", () => {
  test("Needs Review sorts older snapshots oldest activity first regardless of follow-ups", async ({
    page,
    biff,
  }) => {
    // Given an older PR with a follow-up, and a newer PR, neither with an opening date
    await requestMyReview(biff, 1, "First PR", {
      updatedAt: "2026-10-18T00:00:00Z",
      files: oneChange,
    });
    await flagFirstHunk(biff, 1);
    await requestMyReview(biff, 2, "Second PR", { updatedAt: "2026-10-19T00:00:00Z" });
    await syncInbox(biff);

    // When the review queue opens
    await page.goto("/needs-review");

    // Then missing creation dates fall back to oldest activity first
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });

  test("Needs Review lists PRs oldest opened first regardless of recent activity", async ({
    page,
    biff,
  }) => {
    // Given a newer PR before an older PR on GitHub
    await requestMyReview(biff, 1, "First PR", { createdAt: "2026-10-15T00:00:00Z" });
    // And the oldest PR also has the most recent activity
    await requestMyReview(biff, 2, "Second PR", {
      createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-10-19T00:00:00Z",
    });
    await syncInbox(biff);

    // When the review queue opens
    await page.goto("/needs-review?author=all");

    // Then opening dates, not snapshot order or activity dates, determine review order
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR", "First PR"]);
  });

  test("My PRs lists PRs with the same opening date in a stable order", async ({ page, biff }) => {
    // Given equal opening dates, with the second PR opened on GitHub first
    await openMyPullRequest(biff, 2, "Second PR", { createdAt: "2026-10-01T00:00:00Z" });
    // And different activity dates that must not break the tie
    await openMyPullRequest(biff, 1, "First PR", {
      createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-10-19T00:00:00Z",
    });
    await syncInbox(biff);

    // When My PRs opens
    await page.goto("/prs");

    // Then the PR identity breaks ties consistently
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });

  test("My PRs lists PRs newest opened first regardless of recent activity", async ({
    page,
    biff,
  }) => {
    // Given an older PR before a newer PR on GitHub
    // And the oldest PR has the most recent activity
    await openMyPullRequest(biff, 1, "First PR", {
      createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-10-19T00:00:00Z",
    });
    await openMyPullRequest(biff, 2, "Second PR", { createdAt: "2026-10-15T00:00:00Z" });
    await syncInbox(biff);

    // When My PRs opens
    await page.goto("/prs");

    // Then the newest work appears first rather than the most recently updated work
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR", "First PR"]);
  });

  test("My PRs sorts older snapshots newest activity first", async ({ page, biff }) => {
    // Given PRs without opening dates and newer activity on the second PR
    await openMyPullRequest(biff, 1, "First PR", { updatedAt: "2026-10-18T00:00:00Z" });
    await openMyPullRequest(biff, 2, "Second PR", { updatedAt: "2026-10-19T00:00:00Z" });
    await syncInbox(biff);

    // When My PRs opens
    await page.goto("/prs");

    // Then missing creation dates fall back to newest activity first
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR", "First PR"]);
  });
});
