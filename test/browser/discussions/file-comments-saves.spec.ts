import { activity } from "../fixtures/activity";
import { failRequests, holdRequests, recordRequests } from "../support/requests";
import { expect, test } from "../support/server";
import { openReview, resolvedOnGitHub, threadId } from "../support/fileComments";

test.describe("File comments", () => {
  test.use({ reducedMotion: "reduce" });

  test("failed background replies retain their text when the thread reopens", async ({
    page,
    biff,
  }) => {
    // Given a thread whose reply GitHub will reject
    await openReview(page, biff);
    await biff.fakes.githubFailures.create.mutate({
      method: "postComment",
      message: "Reply rejected",
    });
    // And an unsent reply
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await page.keyboard.press("Enter");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Keep this failed reply");

    // When the reply fails
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await activity(page, /Activity: .*attention/).click();
    await page.getByText("Reply rejected", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Close activity", exact: true }).click();
    // And the comments dialog is closed and the thread reopened
    await page.getByRole("button", { name: "Close file comments", exact: true }).click();
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await page.keyboard.press("Enter");

    // Then the failed text remains available after reopening the thread
    await expect(
      page
        .getByRole("dialog", { name: "File comments", exact: true })
        .getByRole("combobox", { name: "Thread reply", exact: true }),
    ).toHaveValue("Keep this failed reply");
  });

  test("another thread can save while the first is still pending", async ({ page, biff }) => {
    // Given the first thread's resolution request is held
    const ids = await openReview(page, biff);
    const held = await holdRequests(
      page,
      "pr.resolveThread",
      (input) => input.id === threadId(ids.current),
    );
    // And file comments is focused on that thread
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();

    // When the reader resolves it, moves down, and resolves the next thread
    await page.keyboard.press("r");
    await page.keyboard.press("j");
    await page.keyboard.press("r");

    // Then the file's next thread, the orphaned one, can reach the server independently
    await expect.poll(() => resolvedOnGitHub(biff, ids.orphaned)).toBe(true);
    await held.waitForHeld(1);
    await held.release();
    await activity(page, "Activity: Saved").waitFor();
  });

  test("reopening a thread shows immediately while its resolution is still pending", async ({
    page,
    biff,
  }) => {
    // Given the first write is held on its way to the server
    await openReview(page, biff);
    const held = await holdRequests(page, "pr.resolveThread");
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Back to file comments", exact: true }).focus();

    // When the reader resolves and immediately reopens the same thread
    await page.keyboard.press("r");
    await page.keyboard.press("u");
    await page.keyboard.press("Escape");

    // Then the thread is open again before either request completes
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Current discussion" }),
    ).not.toHaveAttribute("data-resolved", "");
    await held.waitForHeld(2);
    await held.release();
    await activity(page, "Activity: Saved").waitFor();
  });

  test("reopening the modal retains a pending optimistic change", async ({ page, biff }) => {
    // Given a held resolution request
    await openReview(page, biff);
    const held = await holdRequests(page, "pr.resolveThread");
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    // And a thread has been optimistically resolved
    await page.keyboard.press("r");

    // When the comments modal is closed and reopened, its count already reflecting the resolution
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /^File comments \(/ }).click();

    // Then the unresolved server snapshot does not undo the pending collapse
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Current discussion" }),
    ).toHaveAttribute("data-resolved", "");
    await held.waitForHeld(1);
    await held.release();
    await activity(page, "Activity: Saved").waitFor();
  });

  test("failed background saves have a working retry", async ({ page, biff }) => {
    // Given GitHub fails the first resolution attempt
    const ids = await openReview(page, biff);
    const failure = await biff.fakes.githubFailures.create.mutate({
      method: "setThreadResolved",
      message: "Temporary save failure",
    });
    // And the reader has attempted to resolve a thread
    await page.keyboard.press("Shift+C");
    await page.keyboard.press("r");
    await activity(page, "Activity: 1 operation needs attention").click();
    await page.getByText("Temporary save failure", { exact: true }).waitFor();

    // When GitHub recovers and Retry is clicked
    await biff.fakes.githubFailures.delete.mutate(failure);
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await activity(page, "Activity: Saved").waitFor();

    // Then the failed resolve is retried and persisted
    expect(await resolvedOnGitHub(biff, ids.current)).toBe(true);
  });

  test("background failures remain visible after navigating away", async ({ page, biff }) => {
    // Given a held request that will fail
    await openReview(page, biff);
    const held = await holdRequests(page, "pr.resolveThread");
    // And a resolution has been started
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await page.keyboard.press("r");
    await held.waitForHeld(1);

    // When the reader closes the modal and navigates away before completion
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page.getByRole("link", { name: "Working Copies", exact: true }).click();
    await held.fail("Save failed after leaving");

    // Then the app shell retains the failed save and its retry action
    await activity(page, "Activity: 1 operation needs attention").click();
    // Other entries, such as seen-hunk history, may be listed too.
    await expect(
      page.locator(".activity-entry").filter({ hasText: "Save failed after leaving" }),
    ).toHaveText("Thread src/example.ts:1Save failed after leavingRetry");
  });

  test("a refresh failure does not roll back an acknowledged save", async ({ page, biff }) => {
    // Given the resolution can save but its follow-up refresh will fail
    await openReview(page, biff);
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await failRequests(page, "pr.conversation", "Refresh unavailable");

    // When the resolution is acknowledged and the refresh fails
    const refresh = page.waitForResponse(
      (response) => response.url().includes("/api/trpc/pr.conversation") && !response.ok(),
    );
    await page.keyboard.press("r");
    await refresh;
    // File comments shows the conversation's activity, including its failed refresh, while it is open.
    await activity(page, "Activity: 1 operation needs attention").waitFor();

    // Then the server-acknowledged resolution stays collapsed
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Current discussion" }),
    ).toHaveAttribute("data-resolved", "");
  });

  test("unsaved work is protected from an accidental browser reload", async ({ page, biff }) => {
    // Given a held background write
    await openReview(page, biff);
    const held = await holdRequests(page, "pr.resolveThread");
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await page.keyboard.press("r");

    // When the browser checks whether it can unload the app
    // Then the pending write requests an unsaved-work warning
    await expect
      .poll(() =>
        page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }))),
      )
      .toEqual(true);
    await held.waitForHeld(1);
    await held.release();
    await activity(page, "Activity: Saved").waitFor();
  });

  test("saving a GitHub reply selects the next thread before GitHub accepts it", async ({
    page,
    biff,
  }) => {
    // Given a reply whose GitHub request is held
    await openReview(page, biff);
    await biff.fakes.githubHolds.create.mutate({ method: "postComment" });
    // And a reply composed inside file comments
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Save this in the background");

    // When the reply is submitted
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();

    // Then the next thread is ready inside the still-open file-comments browser
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
    ).toBeFocused();
  });

  test("a GitHub reply retries with the original submission ID and text", async ({
    page,
    biff,
  }) => {
    // Given a publication that GitHub interrupts once
    const ids = await openReview(page, biff);
    const attempts = recordRequests(page, "pr.postComment");
    const failure = await biff.fakes.githubFailures.create.mutate({
      method: "postComment",
      message: "Publication interrupted",
    });
    // And a reply is submitted from file comments
    await page.getByRole("button", { name: "File comments (2 unread)", exact: true }).click();
    await page.keyboard.press("Enter");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Do not lose or duplicate this reply");
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await activity(page, /Activity: .*attention/).click();
    await page.getByText("Publication interrupted", { exact: true }).waitFor();

    // When GitHub recovers and the background error is retried
    await biff.fakes.githubFailures.delete.mutate(failure);
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await activity(page, "Activity: Saved").waitFor();

    // Then the same immutable submission is retried
    expect(attempts).toMatchObject([
      { body: "Do not lose or duplicate this reply", replyTo: ids.current },
      attempts[0]!,
    ]);
  });

  test("an old background completion does not clear a newer reply draft", async ({
    page,
    biff,
  }) => {
    // Given a submitted reply whose GitHub request is held
    await openReview(page, biff);
    const hold = await biff.fakes.githubHolds.create.mutate({ method: "postComment" });
    await page.getByRole("button", { name: /^File comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("First reply");
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    // And the reader reopened the thread and typed different text
    await page.locator(".file-comment-thread").filter({ hasText: "Current discussion" }).click();
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Keep this newer draft");

    // When the older publication succeeds
    await biff.fakes.githubHolds.delete.mutate(hold);
    await activity(page, "Activity: Saved").waitFor();

    // Then the newer text remains in the reopened composer
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveValue(
      "Keep this newer draft",
    );
  });

  test("modal activity returns to the shell while a save is pending", async ({ page, biff }) => {
    // Given a held thread resolution in the comments modal
    await openReview(page, biff);
    await holdRequests(page, "pr.resolveThread");
    await page.keyboard.press("Shift+C");
    await page.keyboard.press("r");
    const modal = page.getByRole("dialog", { name: "File comments", exact: true });
    await modal.getByRole("button", { name: "Activity: Saving (1)", exact: true }).waitFor();

    // When the modal closes before the request completes
    await page.keyboard.press("Escape");

    // Then its pending work is owned by the shell header
    await expect(page.locator(".review-navigation > .activity-slot")).toHaveAttribute(
      "data-activity-state",
      "saving",
    );
  });

  test("Escape closes activity without closing its parent dialog", async ({ page, biff }) => {
    // Given the activity panel open inside the comments modal
    await openReview(page, biff);
    await page.keyboard.press("Shift+C");
    const modal = page.getByRole("dialog", { name: "File comments", exact: true });
    await modal.getByRole("button", { name: /^Activity:/ }).click();
    await page.getByRole("button", { name: "Close activity", exact: true }).waitFor();

    // When the reader dismisses the activity panel
    await page.keyboard.press("Escape");
    await page
      .getByRole("button", { name: "Close activity", exact: true })
      .waitFor({ state: "hidden" });

    // Then the comments modal stays open
    await expect(modal).toBeVisible();
  });

  test("question-mark help belongs to the nested activity panel", async ({ page, biff }) => {
    // Given focus in an activity panel inside a native modal
    await openReview(page, biff);
    await page.keyboard.press("Shift+C");
    await page
      .getByRole("dialog", { name: "File comments", exact: true })
      .getByRole("button", { name: /^Activity:/ })
      .click();
    const activity = page.getByRole("dialog", { name: "Activity", exact: true });

    // When the reader requests keyboard help
    await page.keyboard.press("?");

    // Then only the activity panel's help expands
    await expect(page.locator('.shortcuts-toggle[aria-expanded="true"]')).toHaveCount(1);
    await expect(
      activity.getByRole("button", { name: "Keyboard shortcuts", exact: true }),
    ).toHaveAttribute("aria-expanded", "true");
  });
});
