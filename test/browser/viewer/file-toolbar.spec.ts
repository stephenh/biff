import type { Locator, Page } from "@playwright/test";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { expect, test, type Biff } from "../support/server";
import { syncPullRequest } from "../support/pullRequests";

test.describe("file-toolbar", () => {
  test.use({ reducedMotion: "reduce" });

  test("a narrow window shows the file controls in a menu", async ({ page, biff }) => {
    // Given a review in a narrow window
    await page.setViewportSize({ width: 800, height: 900 });
    await openReview(page, biff);
    // And the top bar hides the controls
    await expect(fileTools(page)).toHaveCount(0);
    // When the reader opens the menu
    await page.getByRole("button", { name: "More file controls" }).click();
    // Then it lists the controls
    await expect(fileTools(page)).toHaveCount(6);
  });

  test("choosing a file control closes the menu", async ({ page, biff }) => {
    // Given an open menu
    await page.setViewportSize({ width: 800, height: 900 });
    await openReview(page, biff);
    await page.getByRole("button", { name: "More file controls" }).click();
    // When the reader chooses the comments
    await page.getByRole("button", { name: "File comments (0 unread)" }).click();
    // Then the comments open
    await expect(page.getByRole("dialog", { name: /comments/i })).toBeVisible();
    // And the menu is closed
    await expect(fileTools(page)).toHaveCount(0);
  });

  test("the file controls stay in one row in a window just wide enough to show them", async ({
    page,
    biff,
  }) => {
    // Given a window just wide enough to show the controls without a menu
    await page.setViewportSize({ width: 1001, height: 800 });
    // When a review opens
    await openReview(page, biff);
    // Then every control has the same vertical position
    await expect(fileTools(page)).toHaveCount(6);
    expect(await rowCount(page)).toBe(1);
  });

  test("the icons stay in place when the reader changes files", async ({ page, biff }) => {
    // Given a review of a TypeScript file and a Markdown file
    await createReview(biff, {
      "first.ts": { after: "old();\n" },
      "notes.md": { after: "Notes\n" },
    });
    // And an unread comment on the TypeScript file
    await biff.fakes.comments.create.mutate({
      alias,
      author: "alice",
      body: "Why?",
      path: "first.ts",
      line: 1,
    });
    // And a push that replaced the hunk after the reader saw it, so the hunk is now historical
    const seen = page.waitForResponse(/review\.seeHunk/);
    await openPage(page);
    await seen;
    await biff.fakes.pushes.create.mutate({
      alias,
      files: { "first.ts": { after: "new();\n" }, "notes.md": { after: "Notes\n" } },
    });
    await syncPullRequest(biff, { repo: "example/project", number: 12 });
    await openPage(page);
    await page.getByRole("button", { name: "Historical (1)" }).waitFor();
    await page.getByRole("button", { name: "File comments (1 unread)" }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    const before = await iconPositions(page);
    // When the reader moves to a Markdown file without historical hunks or comments
    await page.keyboard.press("l");
    await page.getByRole("button", { name: "File comments (0 unread)" }).waitFor();
    await expect(page.getByRole("button", { name: /^Historical/ })).toHaveCount(0);
    // Then every icon after Historical, which came first, is where it was
    expect(await iconPositions(page)).toEqual(before.slice(1));
  });

  test("Find test is disabled when Biff can't list tests in the file", async ({ page, biff }) => {
    // Given a review of a Markdown file
    await createReview(biff, { "notes.md": { after: "Notes\n" } });
    // When the reader opens it
    await openPage(page);
    // Then Find test is visible but disabled
    await expect(page.getByRole("button", { name: "Find test" })).toBeDisabled();
  });

  test.describe("on an iPad mini", () => {
    test.use({ viewport: { width: 744, height: 1133 }, hasTouch: true, isMobile: true });

    test("the bottom bar shows the file controls in one row", async ({ page, biff }) => {
      // Given an iPad mini in portrait
      // When a review opens
      await openReview(page, biff);
      // Then the bottom bar shows every control in one row
      await expect(page.locator(".touch-controls").locator(fileTools(page))).toHaveCount(6);
      expect(await rowCount(page)).toBe(1);
    });

    test("the menu of file controls opens fully on screen in Split View", async ({
      page,
      biff,
    }) => {
      // Given a review that shares the screen with another app
      await page.setViewportSize({ width: 500, height: 1133 });
      await openReview(page, biff);
      // When the reader opens the menu
      await page.getByRole("button", { name: "More file controls" }).tap();
      // Then the whole menu is on screen
      await expect(fileTools(page)).toHaveCount(6);
      await expect(page.locator(".file-tools")).toBeInViewport({ ratio: 1 });
    });

    test("the bottom bar fits on the narrowest phones", async ({ page, biff }) => {
      // Given a 320px wide screen
      await page.setViewportSize({ width: 320, height: 568 });
      // When a review opens
      await openReview(page, biff);
      // Then the last button is fully on screen
      await expect(page.getByRole("button", { name: "Comment on selected line" })).toBeInViewport({
        ratio: 1,
      });
    });
  });
});

const alias = "example/project/12";

/** The visible file controls, in either bar or in the open menu. */
function fileTools(page: Page): Locator {
  return page.locator(".file-tools button:visible");
}

/** Count the rows of file controls by their distinct vertical positions. */
async function rowCount(page: Page): Promise<number> {
  const tops = await fileTools(page).evaluateAll((buttons) =>
    buttons.map((button) => button.getBoundingClientRect().top),
  );
  return new Set(tops).size;
}

/** The left edge of each icon in the row. */
async function iconPositions(page: Page): Promise<number[]> {
  return page
    .locator(".file-tools svg")
    .evaluateAll((icons) => icons.map((icon) => icon.getBoundingClientRect().left));
}

/**
 * Open a PR that changes a test file.
 *
 * Biff shows six file controls for it: Find, Symbols, Find test, Freeze, Follow-ups and File
 * comments. The PR has no historical hunks, so Biff hides Historical.
 */
async function openReview(page: Page, biff: Biff) {
  await createReview(biff, { "greeting.test.ts": { after: 'test("greets", () => {});\n' } });
  await openPage(page);
}

/**
 * Create PR 12 with these files.
 *
 * The PR is the reader's own, so a comment by someone else starts unread.
 */
async function createReview(biff: Biff, files: Record<string, FileChange>) {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "Test the greeting",
    author: "reviewer",
    head: "a".repeat(40),
    base: "b".repeat(40),
    files,
  });
}

/** Open PR 12 and wait for the viewer to focus a line. */
async function openPage(page: Page) {
  await page.goto("/pr/example/project/12");
  await page.locator("[data-biff-focused]").waitFor();
}
