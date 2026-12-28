import { expect, test } from "../support/server";
import { openReview } from "../support/fileComments";

test.describe("File comments", () => {
  test.use({ reducedMotion: "reduce" });

  test("current and orphaned comments stay together under their file", async ({ page, biff }) => {
    // Given current and outdated discussions on the same line
    await openReview(page, biff);
    // When file comments opens
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();

    // Then both threads and their replies appear under the file
    await expect(
      page
        .getByRole("dialog", { name: "File comments", exact: true })
        .getByRole("region", { name: "src/example.ts", exact: true })
        .locator(".file-comment-message > .markdown-text"),
    ).toHaveText(["Current discussion", "Orphaned discussion", "An older reply"]);
  });

  test("comments on files absent from the patch remain accessible", async ({ page, biff }) => {
    // Given a discussion on a file absent from the diff
    await openReview(page, biff);
    // When review-wide comments open
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await page.getByRole("button", { name: /^Entire review/ }).click();

    // Then the missing file keeps its own orphaned discussion group
    await expect(
      page
        .getByRole("region", { name: "src/removed.ts", exact: true })
        .locator(".file-comment-message > .markdown-text"),
    ).toHaveText("Discussion on a missing file");
  });

  test("orphaned threads do not acquire a gutter badge on a reused line", async ({
    page,
    biff,
  }) => {
    // Given current and outdated discussions both name line one
    await openReview(page, biff);
    // When the current diff renders
    // Then only the current comment contributes to its line badge
    await expect(page.locator("[data-biff-comments]")).toHaveAttribute(
      "title",
      "1 unread · 1 comment",
    );
  });

  test("orphaned threads follow current threads from all files", async ({ page, biff }) => {
    // Given current discussions on two files and orphaned discussions on existing and missing files
    await openReview(page, biff);
    // When review-wide comments open
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await page.getByRole("button", { name: /^Entire review/ }).click();

    // Then every current discussion appears before the orphaned discussions
    await expect(
      page.locator(".file-comments-body .file-comment-message > .markdown-text"),
    ).toHaveText([
      "Current discussion",
      "Other file discussion",
      "Orphaned discussion",
      "An older reply",
      "Discussion on a missing file",
    ]);
  });
});
