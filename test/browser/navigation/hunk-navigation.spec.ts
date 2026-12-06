import type { Page } from "@playwright/test";
import { expect, test, type Biff } from "../support/server";

test.describe("Hunk navigation", () => {
  test.use({ reducedMotion: "reduce" });

  test("opening a hunk selects its first non-blank addition", async ({ page, biff }) => {
    // Given a review whose first hunk starts with blank additions
    await openReview(page, biff);
    // When the initial hunk receives focus
    // Then the first code line is selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("new first");
  });

  test("n selects the next hunk's first non-blank line", async ({ page, biff }) => {
    // Given the first hunk is selected
    await openReview(page, biff);
    // When the reader advances to the next hunk
    await page.keyboard.press("n");

    // Then leading whitespace is skipped
    await expect(page.locator("[data-biff-focused]")).toHaveText("new second");
  });

  test("p selects the preceding hunk's first non-blank line", async ({ page, biff }) => {
    // Given the reader has advanced to the second hunk
    await openReview(page, biff);
    await page.keyboard.press("n");
    await expect(page.locator("[data-biff-focused]")).toHaveText("new second");

    // When the reader returns to the previous hunk
    await page.keyboard.press("p");

    // Then its first code line is selected rather than its leading blanks
    await expect(page.locator("[data-biff-focused]")).toHaveText("new first");
  });

  test("hunk navigation across files skips leading blank lines", async ({ page, biff }) => {
    // Given the reader has reached the last hunk of the first file
    await openReview(page, biff);
    await page.keyboard.press("n");
    await expect(page.locator("[data-biff-focused]")).toHaveText("new second");

    // When the next hunk is in another file
    await page.keyboard.press("n");

    // Then that hunk's first code line is selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("new third");
  });
});

/**
 * Open the `fixture` working copy. Each hunk in its change starts with blank additions.
 *
 * `first.txt` has two hunks, each led by an empty line and a whitespace-only line, and
 * `second.txt` has one hunk led by an empty line.
 */
async function openReview(page: Page, biff: Biff): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Blank line navigation",
    files: {
      "first.txt": { before: "context\n", after: "\n \t\nnew first\ncontext\n\n \t\nnew second\n" },
      "second.txt": { before: "context\n", after: "context\n\nnew third\n" },
    },
  });
  await page.goto("/workspaces/fixture");
  await expect(page.getByLabel("File reviewed", { exact: true })).toBeEnabled();
  await page.locator("[data-biff-focused]").waitFor();
}
