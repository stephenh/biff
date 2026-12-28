import { activity } from "../fixtures/activity";
import { holdRequests } from "../support/requests";
import { expect, test } from "../support/server";
import { openReview, createReview, focusOrphanedThread } from "../support/fileComments";

test.describe("File comments", () => {
  test.use({ reducedMotion: "reduce" });

  test("C opens file comments rather than the line composer", async ({ page, biff }) => {
    // Given a selected diff line
    await openReview(page, biff);
    // When Shift+C is pressed
    await page.keyboard.press("Shift+C");

    // Then only the file comments dialog opens
    await expect(page.getByRole("dialog")).toHaveAccessibleName("File comments");
  });

  test("j and k move focus between threads", async ({ page, biff }) => {
    // Given review-wide comments focused on the first current thread
    await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await page.getByRole("button", { name: /^Entire review/ }).click();

    // When the reader moves down, back up, then down
    await page.keyboard.press("j");
    await page.keyboard.press("k");
    await page.keyboard.press("j");

    // Then the next current thread receives focus before any orphaned threads
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }),
    ).toBeFocused();
  });

  test("Enter focuses the orphaned thread's first unread message", async ({ page, biff }) => {
    // Given the orphaned thread is selected
    await openReview(page, biff);
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await focusOrphanedThread(page);

    // When the thread is opened
    await page.keyboard.press("Enter");

    // Then Enter can explicitly acknowledge the displayed thread
    // The first unread message takes focus; Space acknowledges it and advances.
    await expect(page.locator("[data-comment-message][data-selected]")).toBeFocused();
  });

  test("Enter opens the selected thread's reply composer", async ({ page, biff }) => {
    // Given an orphaned thread is focused
    await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await focusOrphanedThread(page);

    // When Enter is pressed on the thread
    await page.keyboard.press("Enter");

    // Then its existing discussion is shown inside file comments
    await expect(
      page
        .getByRole("dialog", { name: "File comments", exact: true })
        .locator(".discussion-comment .markdown-text"),
    ).toHaveText(["Orphaned discussion", "An older reply"]);
  });

  test("replying uses the orphaned root comment rather than its reused line", async ({
    page,
    biff,
  }) => {
    // Given the orphaned thread's reply composer
    const ids = await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await focusOrphanedThread(page);
    await page.keyboard.press("Enter");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Still worth fixing");

    // When the reply is saved
    const request = page.waitForRequest((request) =>
      request.url().includes("/api/trpc/pr.postComment"),
    );
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();

    // Then it targets the original GitHub thread
    expect((await request).postDataJSON()).toMatchObject({
      body: "Still worth fixing",
      replyTo: ids.orphaned,
    });
  });

  test("Escape returns from a thread to its position in file comments", async ({ page, biff }) => {
    // Given an open thread inside file comments
    await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await focusOrphanedThread(page);
    await page.keyboard.press("Enter");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).waitFor();

    // When the reply is dismissed
    await page.keyboard.press("Escape");

    // Then the same orphaned thread keeps keyboard focus
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
    ).toBeFocused();
  });

  test("opening from another file focuses that file's comments", async ({ page, biff }) => {
    // Given the second file is selected
    await openReview(page, biff);
    await page.keyboard.press("l");
    await page.getByRole("button", { name: "File comments (1 unread)", exact: true }).waitFor();

    // When file comments opens
    await page.keyboard.press("Shift+C");

    // Then the second file's thread receives focus
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }),
    ).toBeFocused();
  });

  test("Enter navigates into the thread without opening another dialog", async ({ page, biff }) => {
    // Given an orphaned thread selected in file comments
    await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await focusOrphanedThread(page);

    // When the reader navigates into the thread
    await page.keyboard.press("Enter");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).waitFor();

    // Then file comments remains the only modal
    await expect(page.locator("dialog[open]")).toHaveCount(1);
  });

  test("the Back action returns to the selected thread", async ({ page, biff }) => {
    // Given an orphaned thread open inside file comments
    await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await focusOrphanedThread(page);
    await page.keyboard.press("Enter");

    // When Back is clicked
    await page.getByRole("button", { name: "Back to file comments", exact: true }).click();

    // Then the original thread regains focus
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
    ).toBeFocused();
  });

  test("Back retains an unsent reply when the thread is reopened", async ({ page, biff }) => {
    // Given an unsent reply in an orphaned thread
    await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await focusOrphanedThread(page);
    await page.keyboard.press("Enter");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("Keep this draft");

    // When the reader goes back and reopens the same thread
    await page.getByRole("button", { name: "Back to file comments", exact: true }).click();
    await page.keyboard.press("Enter");

    // Then the draft remains in the reply box
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveValue(
      "Keep this draft",
    );
  });

  test("thread navigation shortcuts remain ordinary text while replying", async ({
    page,
    biff,
  }) => {
    // Given a focused reply box
    await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await page.keyboard.press("Enter");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).waitFor();
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).focus();

    // When the reader types navigation keys and a newline
    await page.keyboard.type("jkru");
    await page.keyboard.press("Enter");
    await page.keyboard.type("gc");

    // Then typing does not navigate away from the reply
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveValue(
      "jkru\ngc",
    );
  });

  test("j reclaims diff focus after closing file comments", async ({ page, biff }) => {
    // Given a comments button that regained focus after its modal closed
    await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).focus();

    // When keyboard reading resumes, even at the last line of this small file
    await page.keyboard.press("j");

    // Then focus belongs to the diff rather than the toolbar button
    await expect(
      page.getByRole("main", { name: "Diff reading surface", exact: true }),
    ).toBeFocused();
  });

  test("k clears focus from other toolbar buttons", async ({ page, biff }) => {
    // Given a toolbar button has keyboard focus
    await openReview(page, biff);
    await page.getByRole("button", { name: "Find in review", exact: true }).focus();

    // When the reader moves up in the diff
    await page.keyboard.press("k");

    // Then the reading surface takes keyboard focus
    await expect(
      page.getByRole("main", { name: "Diff reading surface", exact: true }),
    ).toBeFocused();
  });

  test("Space reviews the hunk after j resumes reading", async ({ page, biff }) => {
    // Given the reader closed the comments modal and returned to line navigation
    await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("j");

    // When Space is pressed
    const request = page.waitForRequest((request) =>
      request.url().includes("/api/trpc/review.saveApprovals"),
    );
    await page.keyboard.press("Space");

    // Then it reviews the selected hunk instead of reopening comments
    expect((await request).postDataJSON()).toMatchObject({
      changes: [{ identity: { path: "src/example.ts" }, reviewed: true }],
    });
  });

  test("Space still activates a deliberately focused comments button", async ({ page, biff }) => {
    // Given keyboard focus is intentionally on the comments button
    await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).focus();

    // When Space is used without resuming diff navigation
    await page.keyboard.press("Space");

    // Then native button activation remains available
    await expect(page.getByRole("dialog", { name: "File comments", exact: true })).toBeVisible();
  });

  test("a neighboring file's unread badge opens its file comments", async ({ page, biff }) => {
    // Given the first file is selected and the neighboring file has an unread thread
    await openReview(page, biff);
    // When the neighboring file's badge is clicked
    await page
      .getByRole("button", { name: "1 unread threads in src/other.ts", exact: true })
      .click();

    // Then file comments opens with that file's thread focused
    await expect(
      page
        .getByRole("dialog", { name: "File comments", exact: true })
        .locator(".file-comment-thread")
        .filter({ hasText: "Other file discussion" }),
    ).toBeFocused();
  });

  test("thread navigation works while the unread checkbox has focus", async ({ page, biff }) => {
    // Given file comments with a non-typing checkbox focused
    await openReview(page, biff);
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await page.getByRole("checkbox", { name: /^Unread/ }).focus();

    // When the reader resumes navigation without clearing focus
    await page.keyboard.press("j");

    // Then the next thread is focused
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
    ).toBeFocused();
  });

  test("Space still toggles the focused unread checkbox", async ({ page, biff }) => {
    // Given the native unread checkbox has focus
    await openReview(page, biff);
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    const checkbox = page.getByRole("checkbox", { name: /^Unread/ });
    await checkbox.focus();

    // When Space activates the checkbox
    await page.keyboard.press("Space");

    // Then native activation is retained rather than acknowledging the selected thread
    await expect(checkbox).toBeChecked();
  });

  test("embedded message navigation works from the outer dialog's help", async ({ page, biff }) => {
    // Given a multi-message thread open inside file comments
    await openReview(page, biff);
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await focusOrphanedThread(page);
    await page.keyboard.press("Enter");
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Keyboard shortcuts", exact: true })
      .click();

    // When the reader resumes message navigation from the shared header
    await page.keyboard.press("j");

    // Then the next message receives focus without navigating the background thread list
    await expect(page.locator("[data-comment-message]").nth(1)).toBeFocused();
  });

  test("embedded reply editors still accept navigation letters as text", async ({ page, biff }) => {
    // Given a reply editor focused inside an embedded GitHub thread
    await openReview(page, biff);
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await page.keyboard.press("Enter");
    const reply = page.getByRole("combobox", { name: "Thread reply", exact: true });
    await reply.focus();

    // When the reader types shortcut letters
    await page.keyboard.type("jk hln");

    // Then the draft receives every letter without moving selection or focus
    await expect(reply).toHaveValue("jk hln");
  });

  test("j navigates after clicking resolve while the save is pending", async ({ page, biff }) => {
    // Given a held resolution request in Review comments
    await createReview(biff);
    const held = await holdRequests(page, "pr.resolveThread");
    await page.goto("/pr/example/repo/1?comments=unread");
    const modal = page.getByRole("dialog", { name: "Review comments", exact: true });
    await modal.locator(".file-comment-thread").filter({ hasText: "Current discussion" }).focus();

    // When the reader clicks Resolve thread and continues down without clicking help
    await modal
      .locator(".file-comment-card")
      .filter({ hasText: "Current discussion" })
      .getByRole("button", { name: "Resolve thread", exact: true })
      .click();
    await modal
      .locator(".file-comment-thread")
      .filter({ hasText: "Current discussion" })
      .locator(".file-comment-resolved")
      .waitFor();
    await page.keyboard.press("j");

    // Then the next thread receives focus before the save finishes
    await expect(
      modal.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }),
    ).toBeFocused();
    await held.waitForHeld(1);
    await held.release();
    await activity(page, "Activity: Saved").waitFor();
  });

  test("k navigates after a clicked resolution has saved", async ({ page, biff }) => {
    // Given an orphaned thread selected in Review comments
    await createReview(biff);
    await page.goto("/pr/example/repo/1?comments=unread");
    const modal = page.getByRole("dialog", { name: "Review comments", exact: true });
    await focusOrphanedThread(page);
    // When the reader clicks Resolve thread, lets it save, and continues up
    await modal
      .locator(".file-comment-card")
      .filter({ hasText: "Orphaned discussion" })
      .getByRole("button", { name: "Resolve thread", exact: true })
      .click();
    await activity(page, "Activity: Saved").waitFor();
    await page.keyboard.press("k");
    // Then the previous thread receives focus without clicking help
    await expect(
      modal.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }),
    ).toBeFocused();
  });
});
