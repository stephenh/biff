import { expect, test } from "../support/server";
import { openReview } from "../support/fileComments";

test.describe("File comments", () => {
  test.use({ reducedMotion: "reduce" });

  test("the shared file bar keeps the review controls in order", async ({ page, biff }) => {
    // Given a loaded PR
    await openReview(page, biff);
    // When the file controls are shown
    const buttons = page
      .getByRole("navigation", { name: "File review controls" })
      .getByRole("button");
    // Then Find test appears between Symbols and Freeze
    // Reviewed and hunk progress belong to the file rail, so they aren't in this list.
    await expect
      .poll(() => buttons.evaluateAll((elements) => elements.map((e) => e.ariaLabel)))
      .toEqual([
        "Find in review",
        "Symbols",
        "Find test",
        "Freeze",
        "Follow-ups (0)",
        "Comments (2/4)",
      ]);
  });

  test("replies are indented beneath their root comment", async ({ page, biff }) => {
    // Given a file with a multi-message thread
    await openReview(page, biff);
    // When its comments list opens
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    const thread = page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" });
    const root = await thread.locator(":scope > .file-comment-message").boundingBox();
    const reply = await thread.locator(".file-comment-replies .file-comment-message").boundingBox();

    // Then the reply is visibly nested beneath the root
    expect(reply!.x).toBeGreaterThan(root!.x);
  });

  test("file navigation occupies 77.5% of the shared bar", async ({ page, biff }) => {
    // Given the loaded file bar
    await openReview(page, biff);
    // When its navigation area is measured
    const bar = await page
      .getByRole("region", { name: "File navigation", exact: true })
      .boundingBox();
    const files = await page.locator(".file-navigation").boundingBox();

    // Then files occupy the left 77.5% of the available width
    expect(files!.width / bar!.width).toBeCloseTo(0.775, 2);
  });

  test("file stats share the file selector's row", async ({ page, biff }) => {
    // Given file navigation and review controls
    await openReview(page, biff);
    // When their row positions are measured
    const files = await page.locator(".file-navigation").boundingBox();
    const stats = await page
      .getByRole("navigation", { name: "File review controls", exact: true })
      .boundingBox();

    // Then review controls no longer consume a separate row
    expect(stats!.y).toEqual(files!.y);
  });

  test("the repo and PR number beneath the title link to GitHub", async ({ page, biff }) => {
    // Given a loaded PR
    await openReview(page, biff);
    // When the metadata beneath its title is shown
    const link = page
      .locator(".review-metadata")
      .getByRole("link", { name: "example/repo #1", exact: true });

    // Then the metadata opens the same PR on GitHub
    await expect(link).toHaveAttribute("href", "https://github.com/example/repo/pull/1");
  });

  test("the comments list omits file-path headings and the current-file label", async ({
    page,
    biff,
  }) => {
    // Given a loaded PR with comments across files
    await openReview(page, biff);
    // When file comments opens
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();

    // Then only the modal title is rendered as a heading
    await expect(
      page.getByRole("dialog", { name: "File comments", exact: true }).getByRole("heading"),
    ).toHaveText(["File comments"]);
  });

  test("the comment count and shortcuts sit above the comments", async ({ page, biff }) => {
    // Given file comments is open
    await openReview(page, biff);
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();

    // When the summary and comments positions are measured
    const tools = await page.locator(".file-comments-tools").boundingBox();
    const body = await page.locator(".file-comments-body").boundingBox();

    // Then the count and shortcuts appear before the scrollable comments
    expect(tools!.y + tools!.height).toBeLessThanOrEqual(body!.y);
  });

  test("thread previews use the same reading size for roots and replies", async ({
    page,
    biff,
  }) => {
    // Given current and outdated discussions with a reply
    await openReview(page, biff);
    // When the comments browser opens
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    // Then preview prose keeps its reading size at every thread depth
    expect(
      await page
        .locator(".file-comment-message > .markdown-text")
        .evaluateAll((messages) => messages.map((message) => getComputedStyle(message).fontSize)),
    ).toEqual(["16px", "16px", "16px"]);
  });

  test("reply composers use the review prose reading size", async ({ page, biff }) => {
    // Given the comments browser
    await openReview(page, biff);
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    // When a thread opens for reply
    await page.keyboard.press("Enter");
    // Then composing is as readable as the published comment
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveCSS(
      "font-size",
      "16px",
    );
  });
});
