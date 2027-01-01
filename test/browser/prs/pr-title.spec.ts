import type { Locator, Page } from "@playwright/test";
import type { PullRequestInput } from "../../support/testRouter";
import { holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("pr-title", () => {
  // An iPad mini in portrait. These tests use a mouse, so the header shows the `?` button instead of
  // the reload button. The title is slightly narrower than on a touch screen.
  test.use({ viewport: { width: 744, height: 1133 } });

  test("a narrow window shows a two-line title in full", async ({ page, biff }) => {
    // Given a narrow window
    // When a PR with a two-line title opens
    await openPullRequest(page, biff, { title: twoLines });
    // Then the title takes two lines
    expect((await title(page).boundingBox())!.height).toBe(48);
    // And the whole title is on screen
    await expect(title(page)).toBeInViewport({ ratio: 1 });
    expect(await title(page).evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
  });

  test("a narrow window hides the commit picker while the reader views all changes", async ({
    page,
    biff,
  }) => {
    // Given a narrow window
    // When a PR with two commits opens
    await openPullRequest(page, biff, { title: "Short title" }, 2);
    // Then the header has no commit picker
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

  test("widening the window shows the commit picker when a PR has several commits", async ({
    page,
    biff,
  }) => {
    // Given a PR with two commits in a narrow window
    await openPullRequest(page, biff, { title: "Short title" }, 2);
    // When the window becomes wide, as when the reader rotates an iPad mini to landscape
    await page.setViewportSize({ width: 1133, height: 744 });
    // Then the commit picker is on screen
    await expect(commitPicker(page)).toBeInViewport({ ratio: 1 });
  });

  test("the PR overview links to the PR on GitHub", async ({ page, biff }) => {
    // Given a PR
    await openPullRequest(page, biff, { title: "Short title" });
    // When the reader opens its overview
    await title(page).click();
    // Then the overview shows the repository and number, which link to GitHub
    await expect(
      page.getByRole("dialog").getByRole("link", { name: "example/repo #1", exact: true }),
    ).toHaveAttribute("href", "https://github.com/example/repo/pull/1");
  });

  test("a narrow window keeps the commit picker while the reader views one commit", async ({
    page,
    biff,
  }) => {
    // Given a PR in a narrow window
    await openPullRequest(page, biff, { title: twoLines });
    // When the reader opens one of its commits
    await page.goto(`/pr/example/repo/1?commit=${head}`);
    // Then the commit picker is on screen, so they can go back to All changes
    await expect(commitPicker(page)).toBeInViewport({ ratio: 1 });
  });

  test("a narrow window shows a stacked PR's two-line title in full", async ({ page, biff }) => {
    // Given a narrow window
    // And a PR with another PR stacked on it
    await createNextInStack(biff);
    // When the first PR, which has a two-line title, opens
    await openPullRequest(page, biff, { title: twoLines, headRef: "first" });
    await expect(stackButton(page)).toBeInViewport({ ratio: 1 });
    // Then the title takes two lines
    expect((await title(page).boundingBox())!.height).toBe(48);
    // And the whole title is on screen
    await expect(title(page)).toBeInViewport({ ratio: 1 });
    expect(await title(page).evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
  });

  test("the stack position is right of the title in a narrow window", async ({ page, biff }) => {
    // Given a narrow window
    // And a PR with another PR stacked on it
    await createNextInStack(biff);
    // When the first PR opens
    await openPullRequest(page, biff, { title: "Short title", headRef: "first" });
    // Then the stack button shows the PR's position in the stack
    await expect(stackButton(page)).toHaveText("1/2");
    // And the button starts after the title ends
    const heading = (await title(page).boundingBox())!;
    expect((await stackButton(page).boundingBox())!.x).toBeGreaterThan(heading.x + heading.width);
  });
});

test.describe("pr-title while the PR loads", () => {
  test("the PR number stays in place when the title and the stack load", async ({ page, biff }) => {
    // Given a PR with another PR stacked on it
    await createNextInStack(biff);
    // And a page that has loaded neither the PR nor its stack
    const diff = await holdRequests(page, "pr.openDiff");
    const stack = await holdRequests(page, "pr.stack");
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      title: "Short title",
      headRef: "first",
      files: { "a.ts": { after: "y;\n" } },
    });
    await page.goto("/pr/example/repo/1");
    await expect(title(page)).toHaveText("#1");
    const before = (await title(page).boundingBox())!;
    // When both load
    await diff.release();
    await stack.release();
    await expect(title(page)).toHaveText("#1 Short title");
    await expect(stackButton(page)).toBeVisible();
    // Then the title still starts in the same place, with the number first
    const after = (await title(page).boundingBox())!;
    expect(after.x).toBe(before.x);
    expect(after.y).toBe(before.y);
  });
});

test.describe("pr-title in a wide window", () => {
  // An iPad mini in landscape. It is only 133px wider than the 1000px cutoff for a narrow window, so
  // the title has little room to spare.
  test.use({ viewport: { width: 1133, height: 744 } });

  test("the header fits a stacked PR's two-line title", async ({ page, biff }) => {
    // Given a PR with another PR stacked on it
    await createNextInStack(biff);
    // When the first PR opens, with a title too long for one line of the wide window
    await openPullRequest(page, biff, { title: `${twoLines}. ${twoLines}`, headRef: "first" });
    await expect(stackButton(page)).toBeInViewport({ ratio: 1 });
    // Then the title takes two lines
    expect((await title(page).boundingBox())!.height).toBe(48);
    // And the header holds all of it
    await expectInsideHeader(page, title(page));
  });

  test("the header fits the title and the commit picker while the reader views one commit", async ({
    page,
    biff,
  }) => {
    // Given a PR
    await openPullRequest(page, biff, { title: "Short title" });
    // When the reader opens one of its commits
    await page.goto(`/pr/example/repo/1?commit=${head}`);
    // Then the header holds the commit picker
    await expectInsideHeader(page, commitPicker(page));
    // And it holds the title
    await expectInsideHeader(page, title(page));
  });
});

const head = "a".repeat(40);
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

/** Check that the whole height of an element is inside the header. */
async function expectInsideHeader(page: Page, element: Locator): Promise<void> {
  // The header starts at the window's top edge, so an element that extends above it is partly off
  // screen.
  await expect(element).toBeInViewport({ ratio: 1 });
  const header = (await page.locator(".source-toolbar").boundingBox())!;
  const box = (await element.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(header.y + header.height);
}

/** Stack PR 2 on PR 1. The caller must open PR 1 with `headRef: "first"`, which is PR 2's base. */
async function createNextInStack(biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias: "example/repo/2",
    title: "The next PR in the stack",
    baseRef: "first",
    headRef: "second",
    files: {},
  });
}

/** Open a PR with one or two commits. The first commit is `head`. */
async function openPullRequest(
  page: Page,
  biff: Biff,
  pull: Omit<PullRequestInput, "alias" | "head" | "files">,
  commits: 1 | 2 = 1,
): Promise<void> {
  const files = { "a.ts": { after: "y;\n" } };
  await biff.fakes.pullRequests.create.mutate({ ...pull, alias: "example/repo/1", head, files });
  if (commits === 2) await biff.fakes.pushes.create.mutate({ alias: "example/repo/1", files });
  await page.goto("/pr/example/repo/1");
  await page.locator("[data-biff-focused]").waitFor();
}
