import type { Page } from "@playwright/test";
import { expect, test, type Biff } from "../support/server";

test.describe("pr-title", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 744, height: 1133 } });

  test("a long title takes the place of the row below it", async ({ page, biff }) => {
    // Given an iPad mini in portrait
    // When a PR opens whose title needs two lines
    await openPullRequest(page, biff, longTitle);
    // Then the whole title is on screen
    await expect(title(page)).toBeInViewport({ ratio: 1 });
    expect(await title(page).evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
    // And the repository, PR number and commit picker are hidden
    await expect(details(page)).not.toBeInViewport();
  });

  test("a short title keeps the row below it", async ({ page, biff }) => {
    // Given an iPad mini in portrait
    // When a PR opens whose title fits on one line
    await openPullRequest(page, biff, "Short title");
    // Then the repository, PR number and commit picker are on screen
    await expect(details(page)).toBeInViewport({ ratio: 1 });
  });

  test("choosing one commit keeps the row below a long title", async ({ page, biff }) => {
    // Given a PR whose title needs two lines
    await openPullRequest(page, biff, longTitle);
    // When the reader opens one of its commits
    await page.goto(`/pr/example/repo/1?commit=${head}`);
    // Then the commit picker is on screen, so they can go back to All changes
    await expect(details(page)).toBeInViewport({ ratio: 1 });
  });
});

const head = "a".repeat(40);
const longTitle = "Show descriptions beside shortcut keys and split lists";

/** The button that shows the PR's title. */
function title(page: Page) {
  return page.locator(".pr-title-button");
}

/** The row with the repository, PR number and commit picker. */
function details(page: Page) {
  return page.locator(".review-metadata");
}

/** Open a PR with one commit. */
async function openPullRequest(page: Page, biff: Biff, title: string): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias: "example/repo/1",
    title,
    head,
    files: { "a.ts": { after: "y;\n" } },
  });
  await page.goto("/pr/example/repo/1");
  await page.locator("[data-biff-focused]").waitFor();
}
