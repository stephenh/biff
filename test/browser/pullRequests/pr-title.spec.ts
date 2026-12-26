import type { Page } from "@playwright/test";
import type { PullRequestInput } from "../../support/testRouter";
import { expect, test, type Biff } from "../support/server";

test.describe("pr-title", () => {
  // An iPad mini in portrait. These tests use a mouse, so the header has no reload button, and the
  // title is slightly wider than on a touch screen.
  test.use({ viewport: { width: 744, height: 1133 } });

  test("a narrow window shows a two-line title in full", async ({ page, biff }) => {
    // Given a narrow window
    // When a PR with a two-line title opens
    await openPullRequest(page, biff, { title: twoLines });
    // Then the whole title is on screen
    await expect(title(page)).toBeInViewport({ ratio: 1 });
    expect(await title(page).evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
  });

  test("a narrow window hides the repository and the commit picker", async ({ page, biff }) => {
    // Given a narrow window
    // When a PR opens
    await openPullRequest(page, biff, { title: "Short title" });
    // Then the header has no link to the repository
    await expect(page.locator(".pr-github-link")).toHaveCount(0);
    // And it has no commit picker
    await expect(commitPicker(page)).toHaveCount(0);
  });

  test("the title gets more than half of a narrow window", async ({ page, biff }) => {
    // Given a window as narrow as an iPad mini in portrait, at 744px
    // When a PR opens with a title that fills its space
    await openPullRequest(page, biff, { title: twoLines });
    // Then the title is wider than half the window
    expect((await title(page).boundingBox())!.width).toBeGreaterThan(372);
  });

  test("a narrow window shows the count of reviewed hunks with the ring", async ({
    page,
    biff,
  }) => {
    // Given a narrow window
    // When a PR with one hunk opens
    await openPullRequest(page, biff, { title: "Short title" });
    // Then the header counts the reviewed hunks
    const count = page.locator(".review-progress-ring").getByText("0/1", { exact: true });
    await expect(count).toBeInViewport({ ratio: 1 });
  });

  test("a desktop window shows the count of reviewed hunks", async ({ page, biff }) => {
    // Given a desktop window
    await page.setViewportSize({ width: 1440, height: 900 });
    // When a PR with one hunk opens
    await openPullRequest(page, biff, { title: "Short title" });
    // Then the header shows the count of reviewed hunks above the bar
    await expect(page.locator(".review-progress-label")).toHaveText("Hunks reviewed0 / 1");
  });

  test("widening the window shows the repository and the commit picker", async ({ page, biff }) => {
    // Given a PR in a narrow window
    await openPullRequest(page, biff, { title: "Short title" });
    // When the window becomes wide
    await page.setViewportSize({ width: 1133, height: 744 });
    // Then the link to the repository is on screen
    await expect(page.locator(".pr-github-link")).toBeInViewport({ ratio: 1 });
    // And so is the commit picker
    await expect(commitPicker(page)).toBeInViewport({ ratio: 1 });
  });

  test("a narrow window keeps the commit picker for a single commit", async ({ page, biff }) => {
    // Given a PR in a narrow window
    await openPullRequest(page, biff, { title: twoLines });
    // When the reader opens one of its commits
    await page.goto(`/pr/example/repo/1?commit=${head}`);
    // Then the commit picker is on screen, so they can go back to All changes
    await expect(commitPicker(page)).toBeInViewport({ ratio: 1 });
  });

  test("a stacked PR keeps a two-line title in a narrow window", async ({ page, biff }) => {
    // Given a narrow window
    // And a PR with another PR stacked on it
    await createNextInStack(biff);
    // When the first PR, which has a two-line title, opens
    await openPullRequest(page, biff, { title: twoLines, headRef: "first" });
    await expect(stackButton(page)).toBeInViewport({ ratio: 1 });
    // Then the whole title is on screen
    await expect(title(page)).toBeInViewport({ ratio: 1 });
    expect(await title(page).evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
  });

  test("the stack position is left of the title in a narrow window", async ({ page, biff }) => {
    // Given a narrow window
    // And a PR with another PR stacked on it
    await createNextInStack(biff);
    // When the first PR opens
    await openPullRequest(page, biff, { title: "Short title", headRef: "first" });
    // Then the button shows its position
    await expect(stackButton(page)).toHaveText("1/2");
    // And the button ends before the title starts
    const stack = (await stackButton(page).boundingBox())!;
    expect(stack.x + stack.width).toBeLessThanOrEqual((await title(page).boundingBox())!.x);
  });

  test("the title of a stacked PR stays on screen above a long repository name", async ({
    page,
    biff,
  }) => {
    // Given a window just wide enough to show the repository and the stack buttons
    await page.setViewportSize({ width: 1001, height: 744 });
    // And two PRs in a stack, in a repository with a long name
    await createNextInStack(biff, longRepository);
    // When the reader opens the first one, whose title is too long for one line
    await openPullRequest(page, biff, { title: twoLines, headRef: "first" }, longRepository);
    // Then the stack buttons are on screen
    await expect(page.locator(".pr-stack")).toBeInViewport({ ratio: 1 });
    // And so is the title
    await expect(title(page)).toBeInViewport({ ratio: 1 });
  });
});

test.describe("pr-title on an iPad mini in landscape", () => {
  test.use({ viewport: { width: 1133, height: 744 }, hasTouch: true, isMobile: true });

  test("the header hides the repository and the commit picker", async ({ page, biff }) => {
    // Given an iPad mini in landscape
    // When a PR opens
    await openPullRequest(page, biff, { title: "Short title" });
    // Then the header has no link to the repository
    await expect(page.locator(".pr-github-link")).toHaveCount(0);
    // And it has no commit picker
    await expect(commitPicker(page)).toHaveCount(0);
  });

  test("the header of a stacked PR is shorter than on a desktop", async ({ page, biff }) => {
    // Given a PR with another PR stacked on it
    await createNextInStack(biff);
    // When the first PR opens
    await openPullRequest(page, biff, { title: twoLines, headRef: "first" });
    await expect(stackButton(page)).toBeInViewport({ ratio: 1 });
    // Then the header is shorter than the desktop's 72px
    expect((await page.locator(".source-toolbar").boundingBox())!.height).toBe(52);
  });
});

const head = "a".repeat(40);
const longRepository = "an-organization-with-a-long-name/a-repository-with-a-long-name";
const twoLines = "Show descriptions beside shortcut keys and split lists";

/** The button that shows the PR's title. */
function title(page: Page) {
  return page.locator(".pr-title-button");
}

function commitPicker(page: Page) {
  return page.getByRole("combobox", { name: "PR commit", exact: true });
}

/** The button that shows the PR's position in its stack. */
function stackButton(page: Page) {
  return page.getByRole("button", { name: "Stack: PR 1 of 2", exact: true });
}

/** Create PR 2, which is based on the `first` branch. */
async function createNextInStack(biff: Biff, repository = "example/repo"): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias: `${repository}/2`,
    title: "The next PR in the stack",
    baseRef: "first",
    headRef: "second",
    files: {},
  });
}

/** Open a PR with one commit. */
async function openPullRequest(
  page: Page,
  biff: Biff,
  pull: Omit<PullRequestInput, "alias" | "head" | "files">,
  repository = "example/repo",
): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    ...pull,
    alias: `${repository}/1`,
    head,
    files: { "a.ts": { after: "y;\n" } },
  });
  await page.goto(`/pr/${repository}/1`);
  await page.locator("[data-biff-focused]").waitFor();
}
