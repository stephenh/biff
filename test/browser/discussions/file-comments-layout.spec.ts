import type { Locator } from "@playwright/test";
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

  test("the review comments dialog puts each avatar beside the first line of its message", async ({
    page,
    biff,
  }) => {
    // Given a review with a root comment and a reply
    await openReview(page, biff);
    // When the reader opens the review-wide list
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    const thread = page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" });
    // Then both authors appear beside their text
    await expect
      .poll(() => initialsBesideText(thread.locator(".file-comment-message")))
      .toEqual(["B", "A"]);
  });

  test("an inline thread puts the avatar beside the first line of text", async ({ page, biff }) => {
    // Given a comment on the current line
    await openReview(page, biff);
    // When the reader opens it from the diff
    await page.locator("[data-biff-comments]").click();
    // Then Alice's avatar sits to the left of her comment
    await expect
      .poll(() => initialsBesideText(page.locator(".comment-overlay .discussion-comment")))
      .toEqual(["A"]);
  });

  test("a comment that starts with code keeps the avatar beside the code block", async ({
    page,
    biff,
  }) => {
    // Given a reviewer who posted a snippet without an introduction
    await openReview(page, biff, { comments: { current: { body: "```ts\nreturn value;\n```" } } });
    // When the reader opens the thread
    await page.locator("[data-biff-comments]").click();
    const dialog = page.getByRole("dialog");
    const avatar = await dialog.locator(".comment-avatar").boundingBox();
    const code = await dialog.locator("pre").boundingBox();
    // Then the code starts level with the avatar
    expect(code!.y).toBeCloseTo(avatar!.y, 0);
  });

  test("the inline comment header fits in a compact row", async ({ page, biff }) => {
    // Given a comment on the current line
    await openReview(page, biff);
    // When the reader opens it from the diff
    await page.locator("[data-biff-comments]").click();
    const header = await page.locator(".comment-overlay .comment-header").boundingBox();
    // Then the title and controls fit within 40 pixels
    expect(header!.height).toBeLessThanOrEqual(40);
  });

  test("the fourth line expands a GitHub reply by one line", async ({ page, biff }) => {
    // Given an empty reply on the current line
    await openReview(page, biff);
    await page.locator("[data-biff-comments]").click();
    const reply = page.getByRole("combobox", { name: "Thread reply" });
    const empty = await reply.boundingBox();
    const lineHeight = await reply.evaluate((field) =>
      parseFloat(getComputedStyle(field).lineHeight),
    );
    // When the reader writes four lines
    await reply.fill("One\nTwo\nThree\nFour");
    const filled = await reply.boundingBox();
    // Then the first three lines fit and the fourth adds one line of height
    expect(filled!.height - empty!.height).toBeCloseTo(lineHeight, 0);
  });
});

/** Count an initial only if the first glyph of the message sits beside the avatar. */
async function initialsBesideText(messages: Locator): Promise<string[]> {
  return messages.evaluateAll((elements) =>
    elements.map((element) => {
      const avatar = element.querySelector(".comment-avatar");
      const paragraph = element.querySelector(".markdown-body p");
      const text = paragraph?.firstChild;
      if (!avatar || !paragraph || !text) return "";
      const circle = avatar.getBoundingClientRect();
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 1);
      const glyph = range.getBoundingClientRect();
      const center = glyph.top + glyph.height / 2;
      // An inline author would push the first word to the right of the paragraph's left edge.
      if (Math.abs(glyph.left - paragraph.getBoundingClientRect().left) > 1) return "";
      return circle.right < glyph.left && circle.top <= center && center <= circle.bottom
        ? avatar.textContent
        : "";
    }),
  );
}
