import { expect, test } from "../support/server";
import { openFixtureReview, fileStatusPatch } from "../support/diffViewer";

test.describe("viewer", () => {
  // Each test builds its own context and fixture state, so tests can spread across workers and CI shards.
  test.describe.configure({ mode: "parallel" });
  // Keep layout assertions immediate; reduced motion is also a supported UI mode.
  test.use({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });

  test("the file rail tags added, deleted, and updated files", async ({ page, biff }) => {
    // Given a new file, a deleted file, and an existing file with only added lines
    // When the review opens
    await openFixtureReview(page, biff, fileStatusPatch);

    // Then each filename has its file-level status, not its hunk's addition/deletion status
    await expect(page.locator(".file-rail .file-change-tag")).toHaveText(["A", "D", "U"]);
  });

  test("the file picker includes file status tags before its filenames", async ({ page, biff }) => {
    // Given added, deleted, and updated files in the review
    await openFixtureReview(page, biff, fileStatusPatch);

    // When opening the file list
    await page.keyboard.press("Control+p");

    // Then its rows expose the same compact file statuses as the rail
    await expect(
      page
        .getByRole("listbox", { name: "Files in this review", exact: true })
        .locator(".file-change-tag"),
    ).toHaveText(["A", "D", "U"]);
  });

  test("file status tags use green, red, and orange for additions, deletions, and updates", async ({
    page,
    biff,
  }) => {
    // Given added, deleted, and updated files in the review
    await openFixtureReview(page, biff, fileStatusPatch);
    await page.locator(".file-rail .file-change-tag").first().waitFor();

    // When reading the tags' rendered colors
    const colors = await page
      .locator(".file-rail .file-change-tag")
      .evaluateAll((tags) => tags.map((tag) => getComputedStyle(tag).color));

    // Then the statuses use mint green, coral red, and amber-orange respectively
    expect(colors).toEqual(["rgb(134, 217, 172)", "rgb(241, 153, 168)", "rgb(245, 185, 113)"]);
  });
});
