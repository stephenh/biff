import { activity } from "../fixtures/activity";
import { holdRequests, recordRequests } from "../support/requests";
import { expect, test } from "../support/server";
import {
  alias,
  openReview,
  createReview,
  openPage,
  resolveOnGitHub,
  resolvedOnGitHub,
  threadId,
  focusOrphanedThread,
} from "../support/fileComments";

test.describe("File comments", () => {
  test.use({ reducedMotion: "reduce" });

  test("r resolves the selected GitHub thread instead of opening a reply", async ({
    page,
    biff,
  }) => {
    // Given an orphaned thread selected in the list
    const ids = await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await focusOrphanedThread(page);

    // When resolve is pressed
    await page.keyboard.press("r");
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
    ).toHaveAttribute("data-resolved", "");

    // Then GitHub has the original thread resolved
    await expect.poll(() => resolvedOnGitHub(biff, ids.orphaned)).toBe(true);
  });

  test("resolving a thread collapses its message bodies", async ({ page, biff }) => {
    // Given an orphaned discussion with a reply
    await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await focusOrphanedThread(page);

    // When it is resolved
    await page.keyboard.press("r");
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
    ).toHaveAttribute("data-resolved", "");

    // Then its full message previews are collapsed
    await expect(
      page
        .locator(".file-comment-thread")
        .filter({ hasText: "Orphaned discussion" })
        .locator(".file-comment-message"),
    ).toHaveCount(0);
  });

  test("u leaves the selected resolved thread unchanged in the list", async ({ page, biff }) => {
    // Given a resolved orphaned discussion
    const ids = await createReview(biff);
    await resolveOnGitHub(biff, ids.orphaned);
    await openPage(page);
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await focusOrphanedThread(page);

    // When unresolve is pressed
    await page.keyboard.press("u");

    // Then the original discussion remains resolved
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
    ).toHaveAttribute("data-resolved", "");
  });

  test("Enter opens a collapsed resolved thread for reading", async ({ page, biff }) => {
    // Given a resolved orphaned discussion
    const ids = await createReview(biff);
    await resolveOnGitHub(biff, ids.orphaned);
    await openPage(page);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await focusOrphanedThread(page);

    // When the collapsed thread is opened
    await page.keyboard.press("Enter");

    // Then the complete discussion is readable inside the same modal
    await expect(page.locator(".comment-detail .discussion-comment .markdown-text")).toHaveText([
      "Orphaned discussion",
      "An older reply",
    ]);
  });

  test("r resolves a drilled-in thread without discarding its reply draft", async ({
    page,
    biff,
  }) => {
    // Given an open orphaned thread and an unsent reply
    await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await focusOrphanedThread(page);
    await page.keyboard.press("Enter");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Keep this while resolving");
    // And focus is outside the text field
    await page.getByRole("button", { name: "Back to file comments", exact: true }).focus();

    // When the open thread is resolved
    await page.keyboard.press("r");
    await page.getByRole("button", { name: "Unresolve thread", exact: true }).waitFor();

    // Then the draft remains in the open thread
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveValue(
      "Keep this while resolving",
    );
  });

  test("u unresolves a drilled-in thread", async ({ page, biff }) => {
    // Given a resolved thread opened for reading
    const ids = await createReview(biff);
    await resolveOnGitHub(biff, ids.orphaned);
    await openPage(page);
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await focusOrphanedThread(page);
    await page.keyboard.press("Enter");
    // And focus is outside the reply box
    await page.getByRole("button", { name: "Back to file comments", exact: true }).focus();

    // When unresolve is pressed
    await page.keyboard.press("u");
    await page.getByRole("button", { name: "Resolve thread", exact: true }).waitFor();

    // Then the existing GitHub thread is explicitly reopened
    await expect.poll(() => resolvedOnGitHub(biff, ids.orphaned)).toBe(false);
  });

  test("rejected resolution leaves the thread expanded", async ({ page, biff }) => {
    // Given GitHub will reject resolving the thread
    await openReview(page, biff);
    await biff.fakes.githubFailures.create.mutate({
      method: "setThreadResolved",
      message: "Cannot resolve this thread",
    });
    // And an orphaned discussion is selected
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await focusOrphanedThread(page);

    // When resolution fails
    await page.keyboard.press("r");
    await activity(page, /Activity: .*attention/).click();
    await page.getByText("Cannot resolve this thread", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Close activity", exact: true }).click();

    // Then the thread remains expanded with its reply
    await expect(
      page
        .locator(".file-comment-thread")
        .filter({ hasText: "Orphaned discussion" })
        .locator(".file-comment-message > .markdown-text"),
    ).toHaveText(["Orphaned discussion", "An older reply"]);
  });

  test("resolution shortcuts respect GitHub permissions", async ({ page, biff }) => {
    // Given the current thread cannot be resolved by this user
    const ids = await createReview(biff);
    await biff.fakes.threads.update.mutate({ alias, root: ids.current, canResolve: false });
    await openPage(page);
    const writes = recordRequests(page, "pr.resolveThread");
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();

    // When resolve is pressed
    await page.keyboard.press("r");

    // Then no GitHub write is attempted
    expect(writes).toEqual([]);
  });

  test("resolving collapses the thread before its background request finishes", async ({
    page,
    biff,
  }) => {
    // Given a resolution request held on its way to the server
    await openReview(page, biff);
    const held = await holdRequests(page, "pr.resolveThread");
    // And an orphaned thread selected in file comments
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await focusOrphanedThread(page);

    // When resolve is pressed while the server is still waiting
    await page.keyboard.press("r");
    await activity(page, "Activity: Saving (1)").waitFor();

    // Then the selected thread is already collapsed
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
    ).toHaveAttribute("data-resolved", "");
    await held.waitForHeld(1);
    await held.release();
    await activity(page, "Activity: Saved").waitFor();
  });

  test("unresolving expands the thread before its background request finishes", async ({
    page,
    biff,
  }) => {
    // Given a resolved thread and a held unresolve request
    const ids = await createReview(biff);
    await resolveOnGitHub(biff, ids.orphaned);
    await openPage(page);
    const held = await holdRequests(page, "pr.resolveThread");
    // And the thread is opened from its collapsed row
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await focusOrphanedThread(page);
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Back to file comments", exact: true }).focus();

    // When the reader unresolves it
    await page.keyboard.press("u");
    await page.keyboard.press("Escape");

    // Then the messages expand without waiting for the server
    await expect(
      page
        .locator(".file-comment-thread")
        .filter({ hasText: "Orphaned discussion" })
        .locator(".file-comment-message > .markdown-text"),
    ).toHaveText(["Orphaned discussion", "An older reply"]);
    await held.waitForHeld(1);
    await held.release();
    await activity(page, "Activity: Saved").waitFor();
  });

  test("resolving acknowledges the root comment and every reply", async ({ page, biff }) => {
    // Given an unread thread with a root comment and a reply
    const ids = await openReview(page, biff);
    await page.keyboard.press("Shift+C");
    await focusOrphanedThread(page);
    const receipt = page.waitForRequest((request) =>
      request.url().includes("/api/trpc/pr.resolveThread"),
    );

    // When the reader explicitly resolves the thread
    await page.keyboard.press("r");

    // Then both displayed comments receive durable read receipts
    expect((await receipt).postDataJSON()).toMatchObject({
      id: threadId(ids.orphaned),
      resolved: true,
      keys: [`github:${ids.orphaned}`, `github:${ids.reply}`],
    });
  });

  test("resolving clears unread state before background saves complete", async ({ page, biff }) => {
    // Given held resolution and read requests
    await openReview(page, biff);
    const resolution = await holdRequests(page, "pr.resolveThread");
    const reads = await holdRequests(page, "review.saveCommentReads");
    // And an unread thread selected in the unread-only list
    await page.keyboard.press("Shift+C");
    await page.getByRole("checkbox", { name: /^Unread/ }).check();
    await focusOrphanedThread(page);

    // When its Resolve thread button is clicked
    await page
      .locator(".file-comment-card")
      .filter({ hasText: "Orphaned discussion" })
      .getByRole("button", { name: "Resolve thread", exact: true })
      .click();

    // Then the retained thread no longer shows an unread indicator
    await expect(
      page
        .locator(".file-comment-thread")
        .filter({ hasText: "Orphaned discussion" })
        .getByText("Unread", { exact: true }),
    ).toHaveCount(0);
    await resolution.waitForHeld(1);
    await resolution.release();
    await reads.release();
    await activity(page, "Activity: Saved").waitFor();
  });

  test("Space resolves a GitHub thread started by the reader", async ({ page, biff }) => {
    // Given the reader wrote the first thread
    const ids = await openReview(page, biff, { comments: { current: { author: "reviewer" } } });
    await page.keyboard.press("Shift+C");

    // When the reader completes that thread
    await page.keyboard.press("Space");

    // Then GitHub receives the resolution
    await expect.poll(() => resolvedOnGitHub(biff, ids.current)).toBe(true);
  });

  test("Space advances while the reader's GitHub resolution is pending", async ({ page, biff }) => {
    // Given the reader wrote the first thread, and its resolution request is held
    await openReview(page, biff, { comments: { current: { author: "reviewer" } } });
    const held = await holdRequests(page, "pr.resolveThread");
    await page.keyboard.press("Shift+C");

    // When Space completes the first thread
    await page.keyboard.press("Space");

    // Then focus advances before GitHub acknowledges the save
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
    ).toBeFocused();
    await held.waitForHeld(1);
    await held.release();
    await activity(page, "Activity: Saved").waitFor();
  });

  test("Space does not resolve someone else's thread when the reader only replied", async ({
    page,
    biff,
  }) => {
    // Given Bob started the thread and the reader replied
    const ids = await openReview(page, biff, { comments: { reply: { author: "reviewer" } } });
    await page.keyboard.press("Shift+C");
    await focusOrphanedThread(page);

    // When the reader marks the thread read and advances
    const completed = page.waitForResponse((response) =>
      response.url().includes("/api/trpc/pr.resolveThread"),
    );
    await page.keyboard.press("Space");
    await completed;

    // Then the GitHub thread remains unresolved
    expect(await resolvedOnGitHub(biff, ids.orphaned)).toBe(false);
  });
});
