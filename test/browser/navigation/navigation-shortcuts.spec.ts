import type { Page } from "@playwright/test";
import type { PullRequestInput } from "../../support/testRouter";
import { expect, test, type Biff } from "../support/server";

test.describe("Navigation shortcuts", () => {
  test("g m opens My PRs", async ({ page }) => {
    // Given the working copies dashboard
    await page.goto("/workspaces");
    await page.getByRole("heading", { name: "Working Copies" }).waitFor();

    // When the go-to-PRs sequence is pressed
    await page.keyboard.press("g");
    await page.keyboard.press("m");

    // Then the PR dashboard opens
    await expect(page).toHaveURL("/prs");
  });

  test("g w opens working copies", async ({ page }) => {
    // Given the PR dashboard
    await page.goto("/prs");
    await page.getByRole("heading", { name: "My PRs" }).waitFor();

    // When the go-to-working-copies sequence is pressed
    await page.keyboard.press("g");
    await page.keyboard.press("w");

    // Then the working copies dashboard opens
    await expect(page).toHaveURL("/workspaces");
  });

  test("typing a sequence does not navigate", async ({ page }) => {
    // Given focus in the working copy path field
    await page.goto("/workspaces");
    await page.getByRole("textbox", { name: "Working copy path" }).focus();

    // When the reader types a shortcut sequence
    await page.keyboard.type("gr");

    // Then the dashboard stays open
    await expect(page).toHaveURL("/workspaces");
  });
  test("the PR queue initially focuses the first PR", async ({ page, biff }) => {
    // Given a queue with two PRs
    await createMyPullRequests(biff);

    // When the queue opens
    await page.goto("/prs");

    // Then the first PR link has keyboard focus
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeFocused();
  });

  test("j and k select a PR that Enter opens", async ({ page, biff }) => {
    // Given a queue focused on its first PR
    await createMyPullRequests(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();

    // When the reader moves down, up, then down and opens the focused PR
    await page.keyboard.press("j");
    await page.keyboard.press("k");
    await page.keyboard.press("j");
    await page.keyboard.press("Enter");

    // Then the second PR opens
    await expect(page).toHaveURL("/pr/example/repo/2");
  });
  test("g n switches to Needs Review with a PR focused", async ({ page, biff }) => {
    // Given the authored PR queue
    await createMyPullRequests(biff);
    await createPullRequest(biff, 3, "Requested PR", { author: "author", reviewRequested: true });
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();

    // When the reader uses the go-to sequence from a populated queue
    await page.keyboard.press("g");
    await page.keyboard.press("n");

    // Then the requested queue's first PR receives focus
    await expect(page.getByRole("link", { name: "Requested PR", exact: true })).toBeFocused();
  });

  test("g m switches back to My PRs with a PR focused", async ({ page, biff }) => {
    // Given the requested PR queue
    await createPullRequest(biff, 1, "First PR", { author: "author", reviewRequested: true });
    await syncInbox(biff);
    await page.goto("/needs-review");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();

    // When the reader uses the go-to sequence
    await page.keyboard.press("g");
    await page.keyboard.press("m");

    // Then the authored queue opens
    await expect(page).toHaveURL("/prs");
  });
  test("g g opens the focused PR on GitHub", async ({ page, biff }) => {
    // Given the second PR is focused
    await createMyPullRequests(biff);
    await page
      .context()
      .route("https://github.com/**", (route) => route.fulfill({ body: "GitHub PR" }));
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.keyboard.press("j");

    // When the reader opens GitHub
    const opened = page.context().waitForEvent("page");
    await page.keyboard.press("g");
    await page.keyboard.press("g");
    const github = await opened;

    // Then the focused PR opens in a new tab
    await expect(github).toHaveURL("https://github.com/example/repo/pull/2");
    await github.close();
  });
  test("Shift+Enter opens the focused PR in a new Biff tab", async ({ page, biff }) => {
    // Given the second PR is focused
    await createMyPullRequests(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.keyboard.press("j");

    // When the reader opens the focused PR in a new tab
    const opened = page.context().waitForEvent("page");
    await page.keyboard.press("Shift+Enter");
    const review = await opened;

    // Then the new tab opens the second PR in Biff
    await expect(review).toHaveURL("/pr/example/repo/2");
    const originalSession = await page.context().newCDPSession(page);
    const reviewSession = await page.context().newCDPSession(review);
    const originalWindow = await originalSession.send("Browser.getWindowForTarget");
    const reviewWindow = await reviewSession.send("Browser.getWindowForTarget");
    expect(reviewWindow.windowId).toEqual(originalWindow.windowId);
    await review.close();
  });
  test("author tabs show counts and creation ages, including bots", async ({ page, biff }) => {
    // Given human requests with different creation dates and a separate bot discovery queue
    await requestReviews(page, biff);

    // When Needs Review opens
    await page.goto("/needs-review");

    // Then every author has a tab with count and youngest-to-oldest ages
    await expect(
      page.getByRole("navigation", { name: "Review authors" }).getByRole("link"),
    ).toHaveText(["All", "apatterson (2 2m - 9d)", "dependabot (1 1h - 1h)"]);
  });

  test("h and l filter review authors while preserving All status", async ({ page, biff }) => {
    // Given unread human and bot reviews
    await requestReviews(page, biff);
    await page.goto("/needs-review?filter=all");
    await page.getByRole("link", { name: "Old human PR", exact: true }).waitFor();

    // When the reader moves through the author tabs and back
    await page.keyboard.press("l");
    await page.keyboard.press("l");
    await page.keyboard.press("h");

    // Then both read and unread reviews remain visible for the selected author
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Old human PR", "New human PR"]);
  });

  test("the bot author tab filters the merged review queue", async ({ page, biff }) => {
    // Given human and bot review requests
    await requestReviews(page, biff);
    await page.goto("/needs-review");

    // When the bot author tab is selected
    await page.getByRole("link", { name: "dependabot (1 1h - 1h)", exact: true }).click();

    // Then only the bot review is listed
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Bot PR"]);
  });
  test("go-to hints group destinations under one letter", async ({ page }) => {
    // Given the working copies dashboard
    await page.goto("/workspaces");

    // When the reader hovers over g
    await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
    await page.getByRole("button", { name: "g shortcut", exact: true }).hover();

    // Then the grouped hint lists the available destinations
    await expect(page.getByRole("tooltip")).toHaveText(
      "g wGo to Working Copiesg mGo to My PRs (also g r)g nGo to Needs Review",
    );
  });

  test("page shortcut registrations are removed after navigation", async ({ page, biff }) => {
    // Given a PR inbox with row shortcuts
    await createMyPullRequests(biff);
    await page.goto("/prs");
    // The rows register their shortcuts once the queue renders; help lists only what is registered.
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.keyboard.press("?");
    await page.getByRole("button", { name: "j shortcut", exact: true }).waitFor();

    // When the reader leaves the inbox
    await page.keyboard.press("g");
    await page.keyboard.press("w");

    // Then only the global history and go-to keys remain
    await expect(page.locator(".page-shortcuts .shortcut-key")).toHaveText(["←", "→", "g"]);
  });

  test("j advances the selected PR after clicking shortcut help", async ({ page, biff }) => {
    // Given the first PR is selected before focus moves to the help button
    await createMyPullRequests(biff);
    await page.goto("/prs");
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeFocused();
    await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();

    // When the reader resumes navigation without unfocusing the button
    await page.keyboard.press("j");

    // Then navigation continues from the selected PR rather than restarting the list
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
  });

  test("shortcut hint buttons do not reset the selected PR", async ({ page, biff }) => {
    // Given the last PR is selected before a shortcut hint receives focus
    await createMyPullRequests(biff);
    await page.goto("/prs");
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeFocused();
    await page.keyboard.press("j");
    await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
    await page.getByRole("button", { name: "j shortcut", exact: true }).click();

    // When moving forward at the list boundary
    await page.keyboard.press("j");

    // Then the last PR remains selected instead of jumping back to the first
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
  });

  test("j and k remain text in the PR filter", async ({ page, biff }) => {
    // Given the PR filter has keyboard focus
    await createMyPullRequests(biff);
    await page.goto("/prs");
    const filter = page.getByRole("textbox", { name: "Filter PRs", exact: true });
    await filter.focus();

    // When the reader types navigation letters
    await page.keyboard.type("jk");

    // Then the filter receives both letters rather than navigating PRs
    await expect(filter).toHaveValue("jk");
  });

  test("All authors excludes Dependabot from the Todo count", async ({ page, biff }) => {
    // Given two human reviews and one Dependabot review
    await requestReviews(page, biff);
    // When the human-only All authors view opens
    await page.goto("/needs-review?filter=todo&author=all");
    // Then the Todo count excludes the separately listed bot review
    await expect(
      page
        .getByRole("navigation", { name: "Inbox filters" })
        .getByRole("link", { name: "Todo 2", exact: true }),
    ).toBeVisible();
  });

  test("the Dependabot author tab counts only its own Todo reviews", async ({ page, biff }) => {
    // Given two human reviews and one Dependabot review
    await requestReviews(page, biff);
    // When the separate Dependabot view opens
    await page.goto("/needs-review?filter=todo&author=dependabot");
    // Then its Todo count remains useful without including human reviews
    await expect(
      page
        .getByRole("navigation", { name: "Inbox filters" })
        .getByRole("link", { name: "Todo 1", exact: true }),
    ).toBeVisible();
  });
});

/**
 * Three PRs that request my review: two by apatterson and one by Dependabot.
 *
 * The browser's clock is fixed, so the author tabs show stable ages. The PRs were opened 9 days,
 * 2 minutes and 1 hour before the fixed time.
 */
async function requestReviews(page: Page, biff: Biff): Promise<void> {
  const now = new Date("2026-10-23T12:00:00Z");
  await page.clock.setFixedTime(now);
  for (const [number, title, author, age] of [
    [1, "Old human PR", "apatterson", 9 * 86_400_000],
    [2, "New human PR", "apatterson", 120_000],
    [3, "Bot PR", "dependabot", 3_600_000],
  ] as const)
    await createPullRequest(biff, number, title, {
      author,
      reviewRequested: true,
      createdAt: new Date(now.getTime() - age).toISOString(),
    });
  await syncInbox(biff);
}

/** My two PRs, "First PR" and "Second PR", in the synced inbox. */
async function createMyPullRequests(biff: Biff): Promise<void> {
  await createPullRequest(biff, 1, "First PR");
  await createPullRequest(biff, 2, "Second PR");
  await syncInbox(biff);
}

/** Open PR `number` on GitHub. By default the reader wrote it, which puts it in My PRs. */
async function createPullRequest(
  biff: Biff,
  number: number,
  title: string,
  fields: Partial<PullRequestInput> = {},
): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias: `example/repo/${number}`,
    title,
    author: "reviewer",
    head: number.toString(16).padStart(40, "0"),
    files: {},
    ...fields,
  });
}

/** Have Biff read both inbox tabs from GitHub, as its background poll does, and wait for both. */
async function syncInbox(biff: Biff): Promise<void> {
  for (const tab of ["authored", "requested"] as const) {
    await biff.api.inbox.refresh.mutate({ tab });
    await expect
      .poll(async () => (await biff.api.inbox.list.query({ tab })).refreshing)
      .toBe(false);
  }
}
