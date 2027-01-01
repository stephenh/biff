import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { filesFromPatch, type FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { activity } from "../fixtures/activity";
import { failRequests, holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Line comments", () => {
  test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

  test("selecting and hovering lines never shows an add-comment button", async ({ page, biff }) => {
    // Given a selected code line
    await createWorkingCopy(biff);
    await openReview(page);
    const row = page.locator('[data-content] > [data-line-index="4,3"]');
    await row.click();

    // When the pointer moves over another line
    await page.locator('[data-content] > [data-line-index="5,4"]').hover();

    // Then adding comments remains a keyboard-only action
    await expect(page.getByRole("button", { name: /^Add comment on line/ })).toHaveCount(0);
  });

  test("the unread gutter count opens its thread", async ({ page, biff }) => {
    // Given my question on line three, and the agent's unread answer
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await openReview(page);
    const badge = page.getByRole("button", { name: "1 unread comment on line 3", exact: true });

    // When its gutter count is clicked
    await badge.click();

    // Then the comment composer opens
    await expect(page.getByRole("dialog")).toBeVisible();
  });

  test("c opens a comment on the selected line", async ({ page, biff }) => {
    // Given a selected code line without a thread
    await createWorkingCopy(biff);
    await openReview(page);
    await page.locator('[data-content] > [data-line-index="4,3"]').click();

    // When the comment shortcut is pressed
    await page.keyboard.press("c");

    // Then the comment composer opens
    await expect(page.getByRole("dialog")).toBeVisible();
  });

  test("explicitly acknowledged comments stay read after reload", async ({ page, biff }) => {
    // Given my question, and an agent answer that the reader marks read
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await openReview(page);
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    await page.getByRole("button", { name: "Mark comment read", exact: true }).click();
    await page.getByRole("button", { name: "2 comments on line 3", exact: true }).waitFor();

    // When the review is reloaded
    await page.reload();

    // Then its gutter displays the total instead of an unread count
    await expect(
      page.getByRole("button", { name: "2 comments on line 3", exact: true }),
    ).toHaveCount(1);
  });

  test("new replies count as unread without recounting older messages", async ({ page, biff }) => {
    // Given a thread whose agent answer has been read
    const review = await createWorkingCopy(biff);
    const thread = await startThread(biff, review, question);
    await agentReplies(biff, thread, [answer]);
    await openReview(page);
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    await page.getByRole("button", { name: "Mark comment read", exact: true }).click();
    await page.getByRole("button", { name: "2 comments on line 3", exact: true }).waitFor();

    // And the agent adds a reply
    await agentReplies(biff, thread, ["Updated the constant."]);

    // When the review loads the reply
    await page.reload();

    // Then only the new reply is counted as unread
    await expect(
      page.getByRole("button", { name: "1 unread comment on line 3", exact: true }),
    ).toHaveAttribute("title", "1 unread · 3 comments");
  });

  test("c opens the selected line's existing thread", async ({ page, biff }) => {
    // Given a selected line with an unread thread
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await openReview(page);
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).waitFor();
    await page.locator('[data-content] > [data-line-index="3,2"]').click();

    // When the comment shortcut is pressed
    await page.keyboard.press("c");

    // Then the existing comment is shown instead of a new-thread composer
    await expect(page.getByRole("dialog").getByText(question, { exact: true })).toBeVisible();
  });

  test("file comments includes Biff threads from an old snapshot", async ({ page, biff }) => {
    // Given a Biff thread on line three
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    // And an amend that changes line three, so the thread belongs to the older commit
    await amendLineThree(biff);
    await openReview(page);

    // When file comments opens
    await page.getByRole("button", { name: /^File comments \(/ }).click();

    // Then the old thread is labeled as orphaned
    await expect(page.locator(".file-comment-thread .comment-outdated").first()).toHaveText(
      "Outdated",
    );
  });

  test("file comments replies to the original Biff thread", async ({ page, biff }) => {
    // Given a Biff thread anchored to an older snapshot
    const review = await createWorkingCopy(biff);
    const thread = await startThread(biff, review, question);
    await amendLineThree(biff);
    await openReview(page);
    // And its reply composer is opened from file comments
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page
      .getByRole("textbox", { name: "Thread reply", exact: true })
      .fill("Please keep this change");

    // When the local reply is saved
    const request = page.waitForRequest((request) =>
      request.url().includes("/api/trpc/review.replyToThread"),
    );
    await page.getByRole("button", { name: "Save locally", exact: true }).click();

    // Then it targets the original thread without creating a new anchor
    expect((await request).postDataJSON()).toMatchObject({
      threadId: thread,
      body: "Please keep this change",
    });
  });

  test("Biff threads open within the existing file-comments modal", async ({ page, biff }) => {
    // Given file comments is open on a local review
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await openReview(page);
    await page.getByRole("button", { name: /^File comments \(/ }).click();

    // When the reader opens its thread
    await page.keyboard.press("Enter");
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).waitFor();

    // Then no second modal is opened
    await expect(page.locator("dialog[open]")).toHaveCount(1);
  });

  test("Back retains a local reply draft", async ({ page, biff }) => {
    // Given a local reply entered from file comments
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await openReview(page);
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page
      .getByRole("textbox", { name: "Thread reply", exact: true })
      .fill("Keep the local draft");

    // When the reader goes back and reopens the thread
    await page.getByRole("button", { name: "Back to file comments", exact: true }).click();
    await page.keyboard.press("Enter");

    // Then the local draft remains in the prefocused reply box
    await expect(page.getByRole("textbox", { name: "Thread reply", exact: true })).toHaveValue(
      "Keep the local draft",
    );
  });

  test("R resolves and collapses the selected Biff thread", async ({ page, biff }) => {
    // Given a Biff thread selected in file comments
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await openReview(page);
    await page.getByRole("button", { name: /^File comments \(/ }).click();

    // When resolve is pressed
    await page.keyboard.press("Shift+R");

    // Then the Biff thread is shown as resolved
    await expect(page.locator(".file-comment-thread")).toHaveAttribute("data-resolved", "");
  });

  test("u leaves a collapsed Biff thread unchanged in the list", async ({ page, biff }) => {
    // Given an already resolved Biff thread
    const review = await createWorkingCopy(biff);
    await resolveThread(biff, review, await startThread(biff, review, question));
    await openReview(page);
    await page.getByRole("button", { name: /^File comments \(/ }).click();

    // When unresolve is pressed
    await page.keyboard.press("u");

    // Then its row remains resolved
    await expect(page.locator(".file-comment-thread")).toHaveAttribute("data-resolved", "");
  });

  test("R in an open Biff thread resolves it and returns to the list", async ({ page, biff }) => {
    // Given a Biff thread open inside file comments
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await openReview(page);
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-comment-message]")).toBeFocused();

    // When resolve is pressed
    await page.keyboard.press("Shift+R");

    // Then the list shows the thread's row as resolved
    await expect(page.locator(".file-comment-thread")).toBeFocused();
    await expect(page.locator(".file-comment-thread")).toHaveAttribute("data-resolved", "");
  });

  test("u in an open, resolved Biff thread reopens it", async ({ page, biff }) => {
    // Given a resolved Biff thread opened for reading
    const review = await createWorkingCopy(biff);
    await resolveThread(biff, review, await startThread(biff, review, question));
    await openReview(page);
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await page.keyboard.press("Enter");
    // And focus is outside the reply box
    await page.getByRole("button", { name: "Back to file comments", exact: true }).focus();

    // When unresolve is pressed
    await page.keyboard.press("u");

    // Then the existing thread is open again
    await expect(page.getByRole("button", { name: "Resolve thread", exact: true })).toBeVisible();
  });

  test("pressing ? shows the close shortcut in a comment dialog", async ({ page, biff }) => {
    // Given a standalone comment dialog
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await openReview(page);
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Close comment thread", exact: true }).focus();

    // When the reader requests the dialog's shortcuts
    await page.keyboard.press("?");

    // Then its close shortcut is shown
    await expect(
      dialog
        .getByRole("list", { name: "Available keyboard shortcuts" })
        .getByText("Esc", { exact: true }),
    ).toBeVisible();
  });

  test("closing file comments with X retains the embedded reply draft", async ({ page, biff }) => {
    // Given an unsent reply inside file comments
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await openReview(page);
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page
      .getByRole("textbox", { name: "Thread reply", exact: true })
      .fill("Keep this draft after closing");

    // When the reader closes the whole dialog and reopens it
    await page.getByRole("button", { name: "Close file comments", exact: true }).click();
    await page.getByRole("button", { name: /^File comments \(/ }).click();

    // Then the embedded reply still has its draft
    await expect(page.getByRole("textbox", { name: "Thread reply", exact: true })).toHaveValue(
      "Keep this draft after closing",
    );
  });

  test("the outer X respects an embedded composer's pending save", async ({ page, biff }) => {
    // Given an embedded reply whose save request is held
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await openReview(page);
    await holdRequests(page, "review.replyToThread");
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("Pending reply");

    // When the reply is submitted
    await page.getByRole("button", { name: "Save locally", exact: true }).click();

    // Then closing cannot unmount the pending save's error feedback
    await expect(
      page.getByRole("button", { name: "Close file comments", exact: true }),
    ).toBeDisabled();
  });

  test("c keeps a new comment's source line above the composer", async ({ page, biff }) => {
    // Given a selected line near the bottom of the reading surface
    await createWorkingCopy(biff, hundredLines);
    await positionBottomLine(page);

    // When the comment composer opens
    await page.keyboard.press("c");
    await page.getByRole("dialog").waitFor();

    // Then the whole line is visible above the dialog, with a gap
    const lineBottom = await page
      .locator("[data-biff-focused]")
      .evaluate((element) => element.getBoundingClientRect().bottom);
    const dialog = await page.getByRole("dialog").boundingBox();
    expect(dialog!.y - lineBottom).toBeGreaterThanOrEqual(7);
  });

  test("c keeps an existing thread's source line above its dialog", async ({ page, biff }) => {
    // Given an existing thread on a line near the bottom of the reading surface
    const review = await createWorkingCopy(biff, hundredLines);
    await startThread(biff, review, question, 60);
    await positionBottomLine(page);

    // When its existing thread opens through the c shortcut
    await page.keyboard.press("c");
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).waitFor();

    // Then the dialog sits 8px below the code, even after scrolling the line into view
    const preview = await page
      .locator("[data-biff-focused] [data-biff-comment-preview]")
      .boundingBox();
    const dialog = await page.getByRole("dialog").boundingBox();
    expect(dialog!.y - preview!.y).toBeCloseTo(8, 0);
  });

  test("short viewports retain a visible source line when commenting", async ({ page, biff }) => {
    // Given a shorter window with a selected line at the bottom
    await createWorkingCopy(biff, hundredLines);
    await page.setViewportSize({ width: 1440, height: 600 });
    await positionBottomLine(page);

    // When the comment composer opens
    await page.keyboard.press("c");
    await page.getByRole("dialog").waitFor();

    // Then the line remains fully inside the reading surface and above the dialog
    const line = await page.locator("[data-biff-focused]").boundingBox();
    const viewport = await page.getByRole("main", { name: "Diff reading surface" }).boundingBox();
    const dialog = await page.getByRole("dialog").boundingBox();
    expect(line!.y).toBeGreaterThanOrEqual(viewport!.y);
    expect(dialog!.y - (line!.y + line!.height)).toBeGreaterThanOrEqual(7);
  });

  test("comment placement animates with the line while keeping it unobscured", async ({
    page,
    biff,
  }) => {
    // Given a bottom-of-viewport line with normal animation preferences
    await createWorkingCopy(biff, hundredLines);
    await positionBottomLine(page);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const before = await page
      .locator("[data-biff-focused]")
      .evaluate((element) => element.getBoundingClientRect().bottom);

    // When a comment opens and the first few animation frames render
    await page.keyboard.press("c");
    const samples = await page.evaluate(async () => {
      const positions: { line: number; gap: number }[] = [];
      for (let frame = 0; frame < 6; frame++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const row = document
          .querySelector(".viewport diffs-container")!
          .shadowRoot!.querySelector("[data-biff-focused]")!;
        const line = row.getBoundingClientRect().bottom;
        positions.push({
          line,
          gap: document.querySelector("dialog[open]")!.getBoundingClientRect().top - line,
        });
      }
      return positions;
    });

    // Then the line moves progressively, with the comment box following below it
    expect(samples[0].line).toBeLessThan(before);
    expect(samples.at(-1)!.line).toBeLessThan(samples[0].line);
    expect(Math.min(...samples.map((sample) => sample.gap))).toBeGreaterThanOrEqual(7);
  });

  test("opening and closing a thread leaves it unread", async ({ page, biff }) => {
    // Given an unread conversation
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await openReview(page);
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();

    // When the reader closes it without acknowledging
    await page.keyboard.press("Escape");

    // Then no receipt was written
    expect(await commentReads(biff, review)).toEqual([]);
  });

  test("Space acknowledges optimistically while navigation stays available", async ({
    page,
    biff,
  }) => {
    // Given a read request held on its way to the server
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await openReview(page);
    await holdRequests(page, "review.saveCommentReads");
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();

    // When Space acknowledges and Escape closes before completion
    await expect(page.locator('[data-comment-message][data-selected="true"]')).toBeFocused();
    await page.keyboard.press("Space");
    await page.keyboard.press("Escape");

    // Then the gutter updates without waiting for persistence
    await expect(
      page.getByRole("button", { name: "2 comments on line 3", exact: true }),
    ).toBeVisible();
  });

  test("a failed acknowledgement rolls back and can retry after closing", async ({
    page,
    biff,
  }) => {
    // Given a thread with an unsent reply and a failing read request
    const review = await createWorkingCopy(biff);
    const [reply] = await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await openReview(page);
    const failing = await failRequests(page, "review.saveCommentReads", "Read receipt failed");
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("Keep this draft");
    await page.getByRole("button", { name: "Mark comment read", exact: true }).click();
    await activity(page, /Activity: .*attention/).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).waitFor();

    // When the reader retries from persistent background feedback
    await failing.stop();
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the same exact message becomes durably read
    await expect.poll(() => commentReads(biff, review)).toEqual([`local:${reply}`]);
  });

  test("a reply arriving during acknowledgement remains unread with its draft intact", async ({
    page,
    biff,
  }) => {
    // Given a held read receipt and an unsent reply
    const review = await createWorkingCopy(biff);
    const thread = await startThread(biff, review, question);
    const [reply] = await agentReplies(biff, thread, [answer]);
    await openReview(page);
    const held = await holdRequests(page, "review.saveCommentReads");
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("Still composing");
    await page.getByRole("button", { name: "Mark comment read", exact: true }).click();
    await held.waitForHeld(1);

    // When a new message arrives before the saved snapshot is acknowledged
    await agentReplies(biff, thread, ["Another question"]);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByText("Another question", { exact: true }).waitFor();
    await held.release();
    await expect.poll(() => commentReads(biff, review)).toEqual([`local:${reply}`]);

    // Then the new message still needs an explicit acknowledgement
    await expect(
      page.getByRole("button", { name: "1 unread comment on line 3", exact: true }),
    ).toHaveAttribute("title", "1 unread · 3 comments");
    await expect(page.getByRole("textbox", { name: "Thread reply", exact: true })).toHaveValue(
      "Still composing",
    );
  });

  test("a shared gutter previews both roots before opening a thread", async ({ page, biff }) => {
    // Given two distinct threads at the same coordinate
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await startThread(biff, review, secondQuestion);
    await openReview(page);

    // When the shared gutter is clicked
    await page.getByRole("button", { name: "2 threads on line 3", exact: true }).click();

    // Then the chooser shows separate roots without mounting a composer
    await expect(page.locator(".line-thread-preview")).toHaveText([question, secondQuestion]);
    await expect(page.locator(".comment-overlay, .comment-detail")).toHaveCount(0);
    expect(await commentReads(biff, review)).toEqual([]);
  });

  test("c and j choose the second root before Enter opens its composer", async ({ page, biff }) => {
    // Given a focused source line with two separate threads
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await startThread(biff, review, secondQuestion);
    await openReview(page);
    // The center of this row falls on a preview. Click the source text above both previews.
    await page
      .locator("[data-content] > [data-line]")
      .filter({ hasText: "const PAGE_SIZE = 50;" })
      .click({ position: { x: 30, y: 10 } });

    // When choosing the second root from the keyboard
    await page.keyboard.press("c");
    await page.getByRole("dialog", { name: "Choose comment thread" }).waitFor();
    await page.keyboard.press("j");
    await page.keyboard.press("Enter");

    // Then only the chosen thread appears in the dialog
    await expect(page.locator(".comment-overlay .markdown-text")).toHaveText([secondQuestion]);
    await expect(page.getByRole("dialog", { name: "Choose comment thread" })).toHaveCount(0);
  });

  test("Escape dismisses the chooser and returns focus to its gutter", async ({ page, biff }) => {
    // Given a chooser opened from the shared gutter
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await startThread(biff, review, secondQuestion);
    await openReview(page);
    const gutter = page.getByRole("button", { name: "2 threads on line 3", exact: true });
    await gutter.click();
    await expect(
      page
        .getByRole("dialog", { name: "Choose comment thread" })
        .locator(".line-thread-choice")
        .first(),
    ).toBeFocused();

    // When the chooser is dismissed without selecting a thread
    await page.keyboard.press("Escape");

    // Then its original gutter is ready for another keyboard action
    await expect(gutter).toBeFocused();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("file comments lists same-line roots separately without a detail switcher", async ({
    page,
    biff,
  }) => {
    // Given two independent roots on the same line
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await startThread(biff, review, secondQuestion);
    await openReview(page);
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await expect(page.locator(".file-comment-thread")).toHaveCount(2);

    // When the second root is opened from the list
    await page.locator(".file-comment-thread").filter({ hasText: secondQuestion }).click();

    // Then detail contains only that thread, with no sibling-thread buttons
    await expect(page.locator(".comment-detail .markdown-text")).toHaveText([secondQuestion]);
    await expect(page.getByRole("navigation", { name: "Threads on this line" })).toHaveCount(0);
  });

  test("rapid Space acknowledgements retain both messages while the first save is held", async ({
    page,
    biff,
  }) => {
    // Given two unread answers and a held receipt request
    const review = await createWorkingCopy(biff);
    const replies = await agentReplies(biff, await startThread(biff, review, question), [
      answer,
      "Second answer",
    ]);
    await openReview(page);
    const held = await holdRequests(page, "review.saveCommentReads");
    await page.getByRole("button", { name: "2 unread comments on line 3", exact: true }).click();
    const messages = page.locator("[data-comment-message]");

    // When both answers are read before the first save completes
    await expect(messages.nth(1)).toBeFocused();
    await page.keyboard.press("Space");
    await held.waitForHeld(1);
    await expect(messages.nth(2)).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.getByRole("button", { name: "Comment read", exact: true })).toHaveCount(2);
    await held.waitForHeld(2);
    await held.release();

    // Then both receipts are durable
    await expect.poll(() => commentReads(biff, review)).toEqual(replies.map((id) => `local:${id}`));
  });

  test("j and k select comments without acknowledging them", async ({ page, biff }) => {
    // Given two unread answers
    const review = await createWorkingCopy(biff);
    const [first] = await agentReplies(biff, await startThread(biff, review, question), [
      answer,
      "Second answer",
    ]);
    await openReview(page);
    await page.getByRole("button", { name: "2 unread comments on line 3", exact: true }).click();
    const messages = page.locator("[data-comment-message]");

    // When moving forward and back before reading the first answer
    await expect(messages.nth(1)).toBeFocused();
    await page.keyboard.press("j");
    await expect(messages.nth(2)).toBeFocused();
    await page.keyboard.press("k");
    await expect(messages.nth(1)).toBeFocused();
    await page.keyboard.press("Space");

    // Then only the first answer has a receipt
    await expect.poll(() => commentReads(biff, review)).toEqual([`local:${first}`]);
  });

  test("r puts the caret at the end of an unsent reply", async ({ page, biff }) => {
    // Given a thread with an unsent reply, read outside its reply box
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await openReview(page);
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    const reply = page.getByRole("textbox", { name: "Thread reply", exact: true });
    await reply.fill("Draft");
    await page.locator("[data-comment-message]").first().focus();

    // When the reader presses r and keeps typing
    await page.keyboard.press("r");
    await page.keyboard.type(" continued");

    // Then the new text follows the draft, without the r
    await expect(reply).toHaveValue("Draft continued");
  });

  test("R in a thread's own dialog resolves the thread and closes the dialog at once", async ({
    page,
    biff,
  }) => {
    // Given a thread open beside its line, and a held resolution request
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await openReview(page);
    const held = await holdRequests(page, "review.resolveBiffThread");
    await page.locator("[data-biff-comment-preview]").click();
    await expect(page.locator("[data-comment-message]")).toBeFocused();

    // When the reader presses R
    await page.keyboard.press("Shift+R");

    // Then the dialog and the thread's preview disappear at once
    await expect(page.locator(".comment-overlay")).toHaveCount(0);
    await expect(page.locator("[data-biff-comment-preview]")).toHaveCount(0);
    await held.waitForHeld(1);
    await held.release();
  });

  test("u in a thread's own dialog reopens the thread and leaves the dialog open", async ({
    page,
    biff,
  }) => {
    // Given a resolved thread open beside its line
    const review = await createWorkingCopy(biff);
    await resolveThread(biff, review, await startThread(biff, review, question));
    await openReview(page);
    await page.getByRole("button", { name: "1 comment on line 3", exact: true }).click();
    await expect(page.locator("[data-comment-message]")).toBeFocused();

    // When the reader reopens it
    await page.keyboard.press("u");

    // Then the open dialog offers to resolve it again
    await expect(page.getByRole("button", { name: "Resolve thread", exact: true })).toBeVisible();
  });

  test("e edits the selected message when it is the reader's own", async ({ page, biff }) => {
    // Given my question selected in its thread
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await openReview(page);
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    await page.locator("[data-comment-message]").first().focus();

    // When the reader presses e
    await page.keyboard.press("e");

    // Then the editor opens with the question's text
    const editor = page.getByRole("textbox", { name: "Edit comment", exact: true });
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue(question);
  });

  test("e does nothing on somebody else's message", async ({ page, biff }) => {
    // Given the agent's answer selected in a thread with my question
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await openReview(page);
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    await expect(page.locator("[data-comment-message]").nth(1)).toBeFocused();

    // When the reader presses e
    await page.keyboard.press("e");

    // Then no editor opens
    await expect(page.getByRole("textbox", { name: "Edit comment", exact: true })).toHaveCount(0);
  });

  test("Escape cancels an edit and leaves the thread's dialog open", async ({ page, biff }) => {
    // Given the reader is editing their question
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await openReview(page);
    await page.locator("[data-biff-comment-preview]").click();
    await expect(page.locator("[data-comment-message]")).toBeFocused();
    await page.keyboard.press("e");
    await page.keyboard.type("Changed my mind");

    // When the reader presses Escape
    await page.keyboard.press("Escape");

    // Then the original message is selected again, ready for the thread's keys
    await expect(page.locator("[data-comment-message]")).toBeFocused();
    await expect(page.locator("[data-comment-message] .markdown-text")).toHaveText(question);
  });

  test("saving an edit returns focus to the message", async ({ page, biff }) => {
    // Given the reader changed their question
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await openReview(page);
    await page.locator("[data-biff-comment-preview]").click();
    await expect(page.locator("[data-comment-message]")).toBeFocused();
    await page.keyboard.press("e");
    await page.getByRole("textbox", { name: "Edit comment", exact: true }).fill("Is 50 enough?");

    // When the edit saves
    await page.getByRole("button", { name: "Save changes", exact: true }).click();

    // Then the changed message is selected again, ready for the thread's keys
    await expect(page.locator("[data-comment-message] .markdown-text")).toHaveText("Is 50 enough?");
    await expect(page.locator("[data-comment-message]")).toBeFocused();
  });

  test("canceling an edit leaves focus on the message, not on Delete", async ({ page, biff }) => {
    // Given the reader is editing their question
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await openReview(page);
    await page.locator("[data-biff-comment-preview]").click();
    await expect(page.locator("[data-comment-message]")).toBeFocused();
    await page.keyboard.press("e");

    // When the reader clicks Cancel, which then turns into the Delete button
    await page.getByRole("button", { name: "Cancel", exact: true }).click();

    // Then the message is selected again
    await expect(page.locator("[data-comment-message]")).toBeFocused();
  });

  test("own messages are read and only own messages expose editing", async ({ page, biff }) => {
    // Given my question and the agent's answer
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await openReview(page);

    // When opening their thread
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();

    // Then edit controls and read status respect ownership
    const messages = page.locator("[data-comment-message]");
    await expect(messages.nth(1).getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(messages.first().getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(
      messages.first().getByRole("button", { name: "Comment read", exact: true }),
    ).toHaveCount(0);
  });

  test("reading shortcuts leave a reply editor untouched", async ({ page, biff }) => {
    // Given a focused reply editor in an unread thread
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await openReview(page);
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    const reply = page.getByRole("textbox", { name: "Thread reply", exact: true });
    await reply.focus();

    // When typing navigation keys and a space
    await page.keyboard.type("j k");

    // Then typing neither navigates nor acknowledges comments
    await expect(reply).toHaveValue("j k");
    expect(await commentReads(biff, review)).toEqual([]);
  });

  test("a failed acknowledgement stays retryable after reading another comment", async ({
    page,
    biff,
  }) => {
    // Given two unread answers and a first receipt that fails
    const review = await createWorkingCopy(biff);
    const [first, second] = await agentReplies(biff, await startThread(biff, review, question), [
      answer,
      "Second answer",
    ]);
    await openReview(page);
    const failing = await failRequests(page, "review.saveCommentReads", "Read receipt failed");
    await page.getByRole("button", { name: "2 unread comments on line 3", exact: true }).click();
    await expect(page.locator("[data-comment-message]").nth(1)).toBeFocused();
    await page.keyboard.press("Space");
    await activity(page, /Activity: .*attention/).waitFor();

    // And the next answer is read after connectivity recovers
    await failing.stop();
    await page.keyboard.press("Space");
    await expect.poll(() => commentReads(biff, review)).toEqual([`local:${second}`]);

    // When the failed receipt is retried from Activity
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then both answers are read
    await expect
      .poll(async () => (await commentReads(biff, review)).sort())
      .toEqual([`local:${first}`, `local:${second}`].sort());
  });

  test("Space in the list reads every message and advances before the save completes", async ({
    page,
    biff,
  }) => {
    // Given a thread with two unread answers, followed by a second thread
    const review = await createWorkingCopy(biff);
    const replies = await agentReplies(biff, await startThread(biff, review, question), [
      answer,
      "Another question",
    ]);
    await startThread(biff, review, secondQuestion);
    await openReview(page);
    const held = await holdRequests(page, "review.saveCommentReads");
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await expect(page.locator(".file-comment-thread").first()).toBeFocused();

    // When Space completes the first thread
    await page.keyboard.press("Space");

    // Then focus advances and the row is read without opening detail or waiting for persistence
    await expect(page.locator(".file-comment-thread").nth(1)).toBeFocused();
    await expect(
      page.locator(".file-comment-thread").first().getByText("Unread", { exact: true }),
    ).toHaveCount(0);
    await expect(page.locator(".comment-detail")).toHaveCount(0);
    await held.waitForHeld(1);
    await held.release();
    await expect.poll(() => commentReads(biff, review)).toEqual(replies.map((id) => `local:${id}`));
  });

  test("message navigation resumes from the thread's help button", async ({ page, biff }) => {
    // Given a thread with two unread answers and focus on its header help
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer, "Second answer"]);
    await openReview(page);
    await page.getByRole("button", { name: "2 unread comments on line 3", exact: true }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Keyboard shortcuts", exact: true })
      .click();

    // When the reader presses j without unfocusing help
    await page.keyboard.press("j");

    // Then the second answer takes focus
    await expect(page.locator("[data-comment-message]").nth(2)).toBeFocused();
  });

  test("message navigation resumes from a thread action button", async ({ page, biff }) => {
    // Given a thread with two unread answers and focus on its footer action
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer, "Second answer"]);
    await openReview(page);
    await page.getByRole("button", { name: "2 unread comments on line 3", exact: true }).click();
    await page.getByRole("button", { name: "Resolve thread", exact: true }).focus();

    // When the reader resumes message navigation
    await page.keyboard.press("j");

    // Then the second answer takes focus instead of leaving navigation trapped in the footer
    await expect(page.locator("[data-comment-message]").nth(2)).toBeFocused();
  });

  test("thread chooser navigation resumes from its help button", async ({ page, biff }) => {
    // Given two threads on one line and their chooser focused on header help
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await startThread(biff, review, secondQuestion);
    await openReview(page);
    await page.getByRole("button", { name: "2 threads on line 3", exact: true }).click();
    const chooser = page.getByRole("dialog", { name: "Choose comment thread", exact: true });
    await chooser.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();

    // When moving to the next thread without returning focus to a choice
    await page.keyboard.press("j");

    // Then navigation continues after the initially selected thread
    await expect(chooser.locator(".line-thread-choice").nth(1)).toBeFocused();
  });

  test("a local reply reads its displayed messages but not a message arriving during the save", async ({
    page,
    biff,
  }) => {
    // Given two unread agent answers in the Biff thread
    const review = await createWorkingCopy(biff);
    const thread = await startThread(biff, review, question);
    const replies = await agentReplies(biff, thread, [answer, "Second answer"]);
    await openReview(page);
    await page.getByRole("button", { name: "2 unread comments on line 3", exact: true }).click();
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("My answer");
    // And the reply save is held
    const held = await holdRequests(page, "review.replyToThread");

    // When an agent message arrives while saving the reply
    await page.getByRole("button", { name: "Save locally", exact: true }).click();
    await held.waitForHeld(1);
    await agentReplies(biff, thread, ["A later question"]);
    await held.release();

    // Then only the displayed messages have durable receipts
    await expect.poll(() => commentReads(biff, review)).toEqual(replies.map((id) => `local:${id}`));
  });

  test("a failed local reply leaves its earlier messages unread", async ({ page, biff }) => {
    // Given a local reply whose save fails
    const review = await createWorkingCopy(biff);
    await agentReplies(biff, await startThread(biff, review, question), [answer]);
    await openReview(page);
    await failRequests(page, "review.replyToThread", "Reply unavailable");
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("My answer");

    // When saving the reply fails
    await page.getByRole("button", { name: "Save locally", exact: true }).click();
    await activity(page, /Activity: .*attention/).waitFor();

    // Then the original message still needs reading
    await expect(
      page.getByRole("button", { name: "Mark comment read", exact: true }),
    ).toBeVisible();
  });

  test("replying in a collaborative review reads earlier agent messages", async ({
    page,
    biff,
  }) => {
    // Given a collaborative review whose session shares the review's Biff thread
    const review = await createWorkingCopy(biff);
    const [reply] = await agentReplies(biff, await startThread(biff, review, question), [answer]);
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/workspaces/fixture?review=${session.id}`);
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("My answer");

    // When the collaborative reply is saved
    await page.getByRole("button", { name: "Save locally", exact: true }).click();

    // Then its earlier agent message has a durable receipt
    await expect.poll(() => commentReads(biff, review)).toEqual([`local:${reply}`]);
  });

  test("saving a local reply selects the next thread in file comments", async ({ page, biff }) => {
    // Given two Biff threads open in file comments
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await startThread(biff, review, secondQuestion);
    await openReview(page);
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: question }).click();
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("My answer");

    // When the local reply is saved
    await page.getByRole("button", { name: "Save locally", exact: true }).click();

    // Then the next thread is ready without reopening file comments
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: secondQuestion }),
    ).toBeFocused();
  });

  test("resolved threads have no inline preview or extra row space", async ({ page, biff }) => {
    // Given an already resolved Biff thread with an unread answer
    const review = await createWorkingCopy(biff);
    const thread = await startThread(biff, review, question);
    await agentReplies(biff, thread, [answer]);
    await resolveThread(biff, review, thread);
    // When the file is loaded
    await openReview(page);
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).waitFor();
    // Then neither the preview nor its row padding remains
    await expect(page.locator("[data-biff-comment-preview], [data-biff-comment-row]")).toHaveCount(
      0,
    );
  });

  test("resolved threads remain accessible from the gutter", async ({ page, biff }) => {
    // Given an already resolved Biff thread with an unread answer
    const review = await createWorkingCopy(biff);
    const thread = await startThread(biff, review, question);
    await agentReplies(biff, thread, [answer]);
    await resolveThread(biff, review, thread);
    await openReview(page);
    // When its gutter marker is opened
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    // Then the resolved discussion can still be read
    await expect(page.locator(".comment-overlay .markdown-text")).toHaveText([question, answer]);
  });

  test("a mixed line's preview opens the unresolved thread", async ({ page, biff }) => {
    // Given resolved and unresolved threads sharing a source coordinate
    const review = await createWorkingCopy(biff);
    await resolveThread(biff, review, await startThread(biff, review, question));
    await startThread(biff, review, secondQuestion);
    await openReview(page);
    // When the remaining inline preview is opened
    await page.locator("[data-biff-comment-preview]").click();
    // Then it opens the unresolved root directly
    await expect(page.locator(".comment-overlay .markdown-text")).toHaveText([secondQuestion]);
  });

  test("resolving a displayed thread removes its existing inline preview", async ({
    page,
    biff,
  }) => {
    // Given an open thread with an inline preview
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await openReview(page);
    await page.locator("[data-biff-comment-preview]").click();
    // When the thread is resolved
    await page.getByRole("button", { name: "Resolve thread", exact: true }).click();
    // Then the preview and its padding are removed from the existing source rows
    await expect(page.locator("[data-biff-comment-preview], [data-biff-comment-row]")).toHaveCount(
      0,
    );
  });

  test("selecting a source row excludes thread previews", async ({ page, biff }) => {
    // Given two open threads on the page size declaration
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await startThread(biff, review, secondQuestion);
    await openReview(page);
    const row = page.locator("[data-content] > [data-biff-comment-row]");
    await row.locator("[data-biff-comment-preview]").nth(1).waitFor();
    // When the reader selects the entire row, including the preview buttons
    const text = await row.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.toString().trim();
    });
    // Then only the source text is in the selection
    expect(text).toEqual("const PAGE_SIZE = 50;");
  });

  test("the inline dialog header omits the file and line", async ({ page, biff }) => {
    // Given a focused line in the diff
    await createWorkingCopy(biff);
    await openReview(page);
    // When the reader starts a comment
    await page.keyboard.press("c");
    const header = page.getByRole("dialog").locator(".comment-header");
    await header.waitFor();
    // Then the header has no second row for the file and line
    await expect(header.locator(".comment-location")).toHaveCount(0);
  });

  test("the dialog stays beside the code when a line has multiple previews", async ({
    page,
    biff,
  }) => {
    // Given two previews under the same line
    const review = await createWorkingCopy(biff);
    await startThread(biff, review, question);
    await startThread(biff, review, secondQuestion);
    await openReview(page);
    const previews = page.locator("[data-biff-comment-preview]");
    // When the reader opens the second thread
    await previews.nth(1).click();
    const dialog = await page.getByRole("dialog").boundingBox();
    // Then the gap starts where the code ends, at the top of the first preview
    const first = await previews.first().boundingBox();
    expect(dialog!.y - first!.y).toBeCloseTo(8, 0);
  });
});

test.describe("Line comments on a touch screen", () => {
  // An iPad mini in portrait. The touch settings make the browser match `(pointer: coarse)`.
  test.use({ viewport: { width: 744, height: 1133 }, hasTouch: true, isMobile: true });

  test("code starts close to the left edge of the screen", async ({ page, biff }) => {
    // Given a two-line file, whose line numbers fit in the narrowest column
    await createTouchPullRequest(biff);
    // When its review opens
    await page.goto(touchReview);
    // Then the line numbers take less than 40px, so the code has the rest
    expect((await touchCode(page).boundingBox())!.x).toBeLessThan(40);
  });

  test("a missing newline at the end of the file doesn't widen the line numbers", async ({
    page,
    biff,
  }) => {
    // Given a file that doesn't end with a newline
    await createTouchPullRequest(biff, "timeout();\nnext();");
    // When its review opens
    await page.goto(touchReview);
    await page.getByText("No newline at end of file").waitFor();
    // Then the line numbers still take less than 40px
    expect((await touchCode(page).boundingBox())!.x).toBeLessThan(40);
  });

  test("the first comment doesn't shift the code sideways", async ({ page, biff }) => {
    // Given an open review without comments
    await createTouchPullRequest(biff);
    await page.goto(touchReview);
    const before = (await touchCode(page).boundingBox())!.x;
    // When someone comments on the first line
    await commentOnFirstLine(biff);
    await page.reload();
    await touchBadge(page).waitFor();
    // Then the code still starts at the same distance from the left edge
    expect((await touchCode(page).boundingBox())!.x).toBe(before);
  });

  test("a comment badge replaces its line number", async ({ page, biff }) => {
    // Given a comment on the first line
    await createTouchPullRequest(biff);
    await commentOnFirstLine(biff);
    // When the review opens
    await page.goto(touchReview);
    // Then the line shows the badge
    await expect(touchBadge(page)).toBeInViewport({ ratio: 1 });
    // And the line number is hidden, so they don't overlap
    await expect(touchLineNumber(page)).toBeHidden();
  });
});

const touchReview = "/pr/example/touch/1";

/** Create a PR that adds a two-line file. */
async function createTouchPullRequest(biff: Biff, after = "timeout();\nnext();\n"): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias: "example/touch/1",
    title: "Add a timeout",
    files: { "example.ts": { after } },
  });
}

/** Comment as Alice, and wait until Biff has fetched the comment from GitHub. */
async function commentOnFirstLine(biff: Biff): Promise<void> {
  await biff.fakes.comments.create.mutate({
    alias: "example/touch/1",
    author: "alice",
    body: "Is this in seconds?",
    path: "example.ts",
    line: 1,
  });
  const pr = { repo: "example/touch", number: 1 };
  await biff.api.pr.conversation.query({ pr, refresh: true });
  await expect
    .poll(async () => (await biff.api.pr.conversation.query({ pr })).sync.refreshing)
    .toBe(false);
}

/** The code on line 1. Its left edge is where the line numbers end. */
function touchCode(page: Page) {
  return page.locator('[data-content] > [data-line="1"]');
}

function touchLineNumber(page: Page) {
  return page.locator('[data-column-number="1"] > [data-line-number-content]');
}

function touchBadge(page: Page) {
  return page.getByRole("button", { name: /comments? on line 1$/ });
}

/** The reader's question on line 3, which starts the spec's main thread. */
const question = "Can we use a named constant here?";

/** The agent's answer to `question`. */
const answer = "Yes, I'll add one.";

/** The reader's second question on line 3, which starts a separate thread. */
const secondQuestion = "Should this return a boolean?";

/** The three files `demo.diff` changes. Line 3 of `src/reviews.ts` is `const PAGE_SIZE = 50;`. */
const demoFiles = filesFromPatch(
  readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8"),
);

/** `src/reviews.ts` with 100 added lines, so a line can sit at the bottom of the viewport. */
const hundredLines: Record<string, FileChange> = {
  "src/reviews.ts": {
    before: "",
    after: Array.from(
      { length: 100 },
      (_, index) => `const line${index + 1} = ${index + 1};\n`,
    ).join(""),
  },
};

/** The `fixture` working copy's review, with its current change's head and base. A new thread's anchor names both. */
interface LocalSnapshot {
  ref: { workingCopy: string; id: string };
  head: string;
  base: string;
}

/** Register the `fixture` working copy, whose one change edits `files`. */
async function createWorkingCopy(
  biff: Biff,
  files: Record<string, FileChange> = demoFiles,
): Promise<LocalSnapshot> {
  const copy = await biff.fakes.workingCopies.create.mutate({ id: "fixture", files });
  const local = await biff.api.workingCopies.openDiff.query({ id: "fixture" });
  return {
    ref: { workingCopy: "fixture", id: local.identity!.id },
    head: copy.selected.commit_id,
    base: copy.base.commit_id,
  };
}

/** Amend the `fixture` change so line 3 of `src/reviews.ts` reads `const PAGE_SIZE = 100;`. */
async function amendLineThree(biff: Biff): Promise<void> {
  const file = demoFiles["src/reviews.ts"]!;
  await biff.fakes.workingCopies.update.mutate({
    id: "fixture",
    files: {
      ...demoFiles,
      "src/reviews.ts": { ...file, after: file.after!.replace("= 50;", "= 100;") },
    },
  });
}

/** Open the `fixture` review and wait for the viewer to focus a line. */
async function openReview(page: Page): Promise<void> {
  await page.goto("/workspaces/fixture");
  await page.locator("[data-biff-focused]").waitFor();
}

/** Start a thread as the reader on `line` of `src/reviews.ts`, and return its ID. */
async function startThread(
  biff: Biff,
  review: LocalSnapshot,
  body: string,
  line = 3,
): Promise<string> {
  const discussion = await biff.api.review.createThread.mutate({
    review: review.ref,
    path: "src/reviews.ts",
    line,
    side: "RIGHT",
    commitId: review.head,
    baseCommitId: review.base,
    body,
    submissionId: crypto.randomUUID(),
  });
  return discussion.threads.find((thread) => thread.messages[0]?.body === body)!.id;
}

/**
 * Post an agent's replies to a thread, through an agent session on the `fixture` working copy.
 *
 * Only the reader can start a thread, so an agent's message is always a reply. Returns each
 * reply's message ID. A read receipt for the reply is `local:<id>`.
 */
async function agentReplies(biff: Biff, threadId: string, bodies: string[]): Promise<string[]> {
  const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
  const ids: string[] = [];
  for (const body of bodies) {
    const id = crypto.randomUUID();
    await biff.api.agentSessions.reply.mutate({ id: session.id, threadId, body, submissionId: id });
    ids.push(id);
  }
  return ids;
}

/** Resolve a thread as the reader, without reading any of its messages. */
async function resolveThread(biff: Biff, review: LocalSnapshot, threadId: string): Promise<void> {
  await biff.api.review.resolveBiffThread.mutate({
    review: review.ref,
    threadId,
    resolved: true,
    keys: [],
  });
}

/** The read receipts the server saved for the review, such as `local:<message id>`. */
async function commentReads(biff: Biff, review: LocalSnapshot): Promise<string[]> {
  return (await biff.api.review.discussion.query({ review: review.ref })).commentReads ?? [];
}

/** Put a real virtualized source row at the bottom, rather than mocking its geometry. */
async function positionBottomLine(page: Page) {
  await openReview(page);
  await page.getByRole("main", { name: "Diff reading surface" }).evaluate((element) => {
    element.scrollTop = 57 * 35;
  });
  const row = page
    .locator("[data-content] > [data-line]")
    .filter({ hasText: "const line60 = 60;" });
  await row.click();
  await row.evaluate((element) => {
    const viewport = (element.getRootNode() as ShadowRoot).host.closest<HTMLElement>(".viewport")!;
    viewport.scrollTop +=
      element.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom + 24;
  });
}
