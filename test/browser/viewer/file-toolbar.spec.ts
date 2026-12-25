import type { Locator, Page } from "@playwright/test";
import { expect, test, type Biff } from "../support/server";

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
    await page.getByRole("button", { name: "Comments (0/0)" }).click();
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

/** The visible file controls, in either bar or in the open menu. */
function fileTools(page: Page): Locator {
  return page.locator(".file-tools > button:visible");
}

/** Count the rows of file controls by their distinct vertical positions. */
async function rowCount(page: Page): Promise<number> {
  const tops = await fileTools(page).evaluateAll((buttons) =>
    buttons.map((button) => button.getBoundingClientRect().top),
  );
  return new Set(tops).size;
}

/**
 * Open a PR that changes a test file.
 *
 * Biff shows six file controls for it: Find, Symbols, Find test, Freeze, Follow-ups and Comments.
 */
async function openReview(page: Page, biff: Biff) {
  await biff.fakes.pullRequests.create.mutate({
    alias: "example/project/12",
    title: "Test the greeting",
    author: "reviewer",
    head: "a".repeat(40),
    base: "b".repeat(40),
    files: { "greeting.test.ts": { after: 'test("greets", () => {});\n' } },
  });
  await page.goto("/pr/example/project/12");
  await page.locator("[data-biff-focused]").waitFor();
}
