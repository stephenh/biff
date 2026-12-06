import type { Page } from "@playwright/test";
import { parsePatchFiles } from "@pierre/diffs";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import type { CommentInput } from "../../support/testRouter";
import { activity } from "../fixtures/activity";
import { failRequests, holdRequests, recordRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("File comments", () => {
  test.use({ reducedMotion: "reduce" });

  test("the shared file bar keeps the review controls in order", async ({ page, biff }) => {
    // Given a loaded PR
    await openReview(page, biff);
    // When the file controls are shown
    // Then symbols, freeze, follow-ups and comments keep their reading order; Reviewed and hunk progress live in the file rail
    await expect(page.getByRole("navigation", { name: "File review controls" })).toHaveText(
      "SymbolsFreezeFollow-ups (0)Comments (2/4)",
    );
  });

  test("current and orphaned comments stay together under their file", async ({ page, biff }) => {
    // Given current and outdated discussions on the same line
    await openReview(page, biff);
    // When file comments opens
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();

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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    await page.getByRole("button", { name: /^Entire review/ }).click();

    // Then the missing file keeps its own orphaned discussion group
    await expect(
      page
        .getByRole("region", { name: "src/removed.ts", exact: true })
        .locator(".file-comment-message > .markdown-text"),
    ).toHaveText("Discussion on a missing file");
  });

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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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
    await page.getByRole("button", { name: /^Comments \(/ }).click();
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    await focusOrphanedThread(page);
    await page.keyboard.press("Enter");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Still worth fixing");

    // When the reply is saved
    const request = page.waitForRequest((request) =>
      request.url().includes("/api/trpc/pr.postComment"),
    );
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();

    // Then it targets the original GitHub thread
    expect((await request).postDataJSON()).toMatchObject({
      body: "Still worth fixing",
      replyTo: ids.orphaned,
    });
  });

  test("Escape returns from a thread to its position in file comments", async ({ page, biff }) => {
    // Given an open thread inside file comments
    await openReview(page, biff);
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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
    await page.getByRole("button", { name: "Comments (1/4)", exact: true }).waitFor();

    // When file comments opens
    await page.keyboard.press("Shift+C");

    // Then the second file's thread receives focus
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }),
    ).toBeFocused();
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

  test("Enter navigates into the thread without opening another dialog", async ({ page, biff }) => {
    // Given an orphaned thread selected in file comments
    await openReview(page, biff);
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    await page.keyboard.press("Enter");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Keep this failed reply");

    // When the reply fails
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await activity(page, /Activity: .*attention/).click();
    await page.getByText("Reply rejected", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Close activity", exact: true }).click();
    // And the comments dialog is closed and the thread reopened
    await page.getByRole("button", { name: "Close file comments", exact: true }).click();
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page.keyboard.press("Enter");

    // Then the failed text remains available after reopening the thread
    await expect(
      page
        .getByRole("dialog", { name: "File comments", exact: true })
        .getByRole("combobox", { name: "Thread reply", exact: true }),
    ).toHaveValue("Keep this failed reply");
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

  test("file navigation occupies seventy percent of the shared bar", async ({ page, biff }) => {
    // Given the loaded file bar
    await openReview(page, biff);
    // When its navigation area is measured
    const bar = await page
      .getByRole("region", { name: "File navigation", exact: true })
      .boundingBox();
    const files = await page.locator(".file-navigation").boundingBox();

    // Then files occupy the left seventy percent of the available width
    expect(files!.width / bar!.width).toBeCloseTo(0.7, 2);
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

  test("r resolves the selected GitHub thread instead of opening a reply", async ({
    page,
    biff,
  }) => {
    // Given an orphaned thread selected in the list
    const ids = await openReview(page, biff);
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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
    await page.getByRole("button", { name: /^Comments \(/ }).click();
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
    await page.getByRole("button", { name: "Comments (1/3)", exact: true }).click();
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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
    await page.getByRole("button", { name: /^Comments \(/ }).click();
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();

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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    await focusOrphanedThread(page);

    // When resolve is pressed while the server is still waiting
    await page.keyboard.press("r");
    await activity(page, "Activity: Saving or syncing (1)").waitFor();

    // Then the selected thread is already collapsed
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
    ).toHaveAttribute("data-resolved", "");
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
    await page.getByRole("button", { name: /^Comments \(/ }).click();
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
    await held.release();
    await activity(page, "Activity: Saved").waitFor();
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();

    // When the reader resolves it, moves down, and resolves the next thread
    await page.keyboard.press("r");
    await page.keyboard.press("j");
    await page.keyboard.press("r");

    // Then the file's next thread, the orphaned one, can reach the server independently
    await expect.poll(() => resolvedOnGitHub(biff, ids.orphaned)).toBe(true);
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
    await page.getByRole("button", { name: /^Comments \(/ }).click();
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
    await held.release();
    await activity(page, "Activity: Saved").waitFor();
  });

  test("reopening the modal retains a pending optimistic change", async ({ page, biff }) => {
    // Given a held resolution request
    await openReview(page, biff);
    const held = await holdRequests(page, "pr.resolveThread");
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    // And a thread has been optimistically resolved
    await page.keyboard.press("r");

    // When the comments modal is closed and reopened, its count already reflecting the resolution
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /^Comments \(/ }).click();

    // Then the unresolved server snapshot does not undo the pending collapse
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Current discussion" }),
    ).toHaveAttribute("data-resolved", "");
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    const sent = page.waitForRequest((request) => request.url().includes("/pr.resolveThread"));
    await page.keyboard.press("r");
    await sent;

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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    await page.keyboard.press("r");

    // When the browser checks whether it can unload the app
    // Then the pending write requests an unsaved-work warning
    await expect
      .poll(() =>
        page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }))),
      )
      .toEqual(true);
    await held.release();
    await activity(page, "Activity: Saved").waitFor();
  });

  test("orphaned threads follow current threads from all files", async ({ page, biff }) => {
    // Given current discussions on two files and orphaned discussions on existing and missing files
    await openReview(page, biff);
    // When review-wide comments open
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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

  test("j reclaims diff focus after closing file comments", async ({ page, biff }) => {
    // Given a comments button that regained focus after its modal closed
    await openReview(page, biff);
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).focus();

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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).focus();

    // When Space is used without resuming diff navigation
    await page.keyboard.press("Space");

    // Then native button activation remains available
    await expect(page.getByRole("dialog", { name: "File comments", exact: true })).toBeVisible();
  });

  test("saving a GitHub reply selects the next thread once GitHub accepts it", async ({
    page,
    biff,
  }) => {
    // Given a reply whose GitHub request is held
    await openReview(page, biff);
    const hold = await biff.fakes.githubHolds.create.mutate({ method: "postComment" });
    // And a reply composed inside file comments
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Save this in the background");

    // When the reply is submitted and GitHub accepts it
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await biff.fakes.githubHolds.delete.mutate(hold);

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
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    await page.keyboard.press("Enter");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Do not lose or duplicate this reply");
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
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
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("First reply");
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    // And the reader typed different text into the still-open composer
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Keep this newer draft");

    // When the older publication succeeds
    await biff.fakes.githubHolds.delete.mutate(hold);
    await activity(page, "Activity: Saved").waitFor();

    // Then the newer text remains in its open composer
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveValue(
      "Keep this newer draft",
    );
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

  test("g jumps from a comment to its file", async ({ page, biff }) => {
    // Given another file's thread selected in the review-wide list
    await openReview(page, biff);
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When the reader goes to its code
    await page.keyboard.press("g");

    // Then that file becomes the active reading surface
    await expect(page.getByLabel("Current file")).toHaveText("other.ts");
  });

  test("g returns keyboard focus to the code", async ({ page, biff }) => {
    // Given a current thread selected in file comments
    await openReview(page, biff);
    await page.keyboard.press("Shift+C");

    // When the reader goes to its code
    await page.keyboard.press("g");

    // Then the diff has keyboard focus outside the modal
    await expect(page.getByRole("main", { name: "Diff reading surface" })).toBeFocused();
  });
  test("g focuses an already-reviewed later hunk in another file", async ({ page, biff }) => {
    // Given a comment on the reviewed second hunk of another file
    const file = {
      before: twoHunks("old first", "old target"),
      after: twoHunks("new first", "new target"),
    };
    await createReview(biff, {
      files: { "src/example.ts": file, "src/other.ts": file },
      comments: { other: { line: 25 } },
    });
    await approveHunk(biff, 25, "src/other.ts");
    await openPage(page);
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When jumping across files to the comment
    await page.keyboard.press("g");

    // Then the comment's line is focused rather than the first hunk
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "25");
  });

  test("g goes to the closest hunk for a comment outside the patch context", async ({
    page,
    biff,
  }) => {
    // Given a current comment between distant hunks, which cover lines 1–4 and 27–30
    const before = Array.from({ length: 30 }, (_, index) => `const line${index + 1} = 0;\n`).join(
      "",
    );
    await openReview(page, biff, {
      files: {
        "src/example.ts": {
          before,
          after: before.replace("line1 = 0", "line1 = 1").replace("line30 = 0", "line30 = 1"),
        },
      },
      comments: { current: { line: 12 } },
    });
    await page.keyboard.press("Shift+C");
    await page.locator(".file-comment-thread").filter({ hasText: "Current discussion" }).focus();

    // When jumping to its code
    await page.keyboard.press("g");

    // Then the server treats a line outside the diff as outdated, so the closest hunk line is focused
    await expect(page.locator("[data-biff-focused]")).toHaveText("const line4 = 0;");
  });

  test("a deferred import render cannot undo a comment jump into a hydrated file", async ({
    page,
    biff,
  }) => {
    // Given a file with folded imports, a first unreviewed hunk, and a later reviewed comment
    const before =
      [
        "import {",
        "  useState,",
        '} from "react";',
        ...Array.from({ length: 107 }, (_, index) => `const line${index + 4} = 0;`),
      ].join("\n") + "\n";
    await createReview(biff, {
      files: {
        "src/example.ts": {
          before,
          after: before
            .replace("useState,", "useMemo,")
            .replace("line78 = 0", "line78 = 1")
            .replace("line90 = 0", "line90 = 1"),
        },
        "src/other.ts": { before: "old value\n", after: "new value\n" },
      },
      comments: { current: { line: 90 } },
    });
    await approveHunk(biff, 90);
    // A fresh visit, not a reload: reloading restores the reading position that jump history keeps in the URL.
    await page.goto("/pr/example/repo/1");
    await page.locator('[data-biff-focused][data-line="78"]').waitFor();
    // And the reader navigates away before selecting the original file's comment
    await page.keyboard.press("l");
    await expect(page.getByLabel("Current file")).toHaveText("other.ts");
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Current discussion" }).focus();

    // When jumping back to the comment after full source has been cached
    await page.keyboard.press("g");

    // Then post-render work preserves the requested reviewed line
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "90");
  });

  test("g jumps from an outdated comment to the closest hunk in another file", async ({
    page,
    biff,
  }) => {
    // Given an outdated comment between the current hunks of another file
    const file = {
      before: twoHunks("old first", "old target"),
      after: twoHunks("new first", "new target"),
    };
    await openReview(page, biff, {
      files: { "src/example.ts": file, "src/other.ts": file },
      comments: { other: { originalLine: 18 } },
    });
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When the reader goes to its code
    await page.keyboard.press("g");

    // Then the closest current hunk is focused in that file, at line 22 where its context starts
    await expect(
      page.getByRole("main", { name: "Diff reading surface" }).locator("[data-biff-focused]"),
    ).toHaveText("line 22");
  });

  test("Go to code follows an outdated comment's renamed file", async ({ page, biff }) => {
    // Given an outdated comment recorded under the file's previous name
    await openReview(page, biff, {
      files: {
        "src/example.ts": { before: "old value\n", after: "new value\n" },
        "src/old-other.ts": { before: twentyLines("old renamed") },
        "src/other.ts": { after: twentyLines("new renamed") },
      },
      patch:
        "diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old value\n+new value\n" +
        "diff --git a/src/old-other.ts b/src/other.ts\nsimilarity index 50%\nrename from src/old-other.ts\nrename to src/other.ts\n--- a/src/old-other.ts\n+++ b/src/other.ts\n@@ -20 +20 @@\n-old renamed\n+new renamed\n",
      comments: { other: { path: "src/old-other.ts", originalLine: 100 } },
    });
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When the button is used for a coordinate beyond the current file's end
    await page.getByRole("button", { name: "Go to code", exact: true }).click();

    // Then navigation reaches the renamed file's closest line
    await expect(page.locator("[data-biff-focused]")).toHaveText("new renamed");
  });

  test("g from an outdated thread preserves its reply draft", async ({ page, biff }) => {
    // Given an outdated thread open with an unsent reply
    await openReview(page, biff);
    await page.keyboard.press("Shift+C");
    await focusOrphanedThread(page);
    await page.keyboard.press("Enter");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Keep this while checking the code");
    // And keyboard focus is outside the reply field
    await page.getByRole("button", { name: "Back to file comments", exact: true }).focus();

    // When the reader goes to code and reopens the same thread
    await page.keyboard.press("g");
    await page.getByRole("main", { name: "Diff reading surface" }).waitFor({ state: "visible" });
    await page.getByRole("button", { name: /^Comments \(/ }).click();

    // Then its original draft remains in the embedded thread
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveValue(
      "Keep this while checking the code",
    );
  });

  test("g stays in comments when an outdated file is absent from the review", async ({
    page,
    biff,
  }) => {
    // Given an outdated discussion whose file disappeared
    await openReview(page, biff);
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page
      .locator(".file-comment-thread")
      .filter({ hasText: "Discussion on a missing file" })
      .focus();

    // When the reader tries to go to its code
    await page.keyboard.press("g");

    // Then the reader stays in the comments modal
    await expect(page.getByRole("dialog", { name: "Review comments", exact: true })).toBeVisible();
  });

  test("g opens an outdated comment's file even without text hunks", async ({ page, biff }) => {
    // Given an outdated comment on a file now showing only a mode change
    await openReview(page, biff, {
      files: {
        "src/example.ts": { before: "old value\n", after: "new value\n" },
        "src/other.ts": { before: "same\n", after: "same\n" },
      },
      patch:
        "diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old value\n+new value\n" +
        "diff --git a/src/other.ts b/src/other.ts\nold mode 100644\nnew mode 100755\n",
      comments: { other: { originalLine: 50 } },
    });
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When going to its code
    await page.keyboard.press("g");

    // Then the file still opens without requiring a line target
    await expect(page.getByLabel("Current file")).toHaveText("other.ts");
  });

  test("g reveals the nearest deletion for an outdated old-side comment", async ({
    page,
    biff,
  }) => {
    // Given an outdated old-side comment beyond the current deletion block
    const middle = Array.from({ length: 8 }, (_, index) => `line ${index + 2}\n`).join("");
    await openReview(page, biff, {
      files: {
        "src/example.ts": {
          before: `old start\n${middle}old first\nold last\n`,
          after: `new start\n${middle}new value\n`,
        },
      },
      comments: { orphaned: { side: "LEFT", originalLine: 100 } },
    });
    await page.keyboard.press("Shift+C");
    await focusOrphanedThread(page);

    // When going to its code
    await page.keyboard.press("g");

    // Then the closest deletion is revealed and focused
    await expect(page.locator("[data-biff-focused]")).toHaveText("old last");
  });

  test("review-wide comments retain best-effort navigation for outdated lines", async ({
    page,
    biff,
  }) => {
    // Given an outdated comment between two current hunks
    await createReview(biff, {
      files: {
        "src/example.ts": {
          before: twoHunks("old first", "old target"),
          after: twoHunks("new first", "new target"),
        },
      },
      comments: { orphaned: { originalLine: 18 } },
    });
    // And the review-wide modal is open rather than the viewer's file modal
    await page.goto("/pr/example/repo/1?comments=unread");
    await focusOrphanedThread(page);

    // When the reader goes to its code through the review owner
    await page.keyboard.press("g");

    // Then the viewer receives an approximate target, line 22 where the closest hunk starts
    await expect(page.locator("[data-biff-focused]")).toHaveText("line 22");
  });

  test("thread navigation works while the unread checkbox has focus", async ({ page, biff }) => {
    // Given file comments with a non-typing checkbox focused
    await openReview(page, biff);
    await page.getByRole("button", { name: /^Comments \(/ }).click();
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
    await page.getByRole("button", { name: /^Comments \(/ }).click();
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
    await page.getByRole("button", { name: /^Comments \(/ }).click();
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
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page.keyboard.press("Enter");
    const reply = page.getByRole("combobox", { name: "Thread reply", exact: true });
    await reply.focus();

    // When the reader types shortcut letters
    await page.keyboard.type("jk hln");

    // Then the draft receives every letter without moving selection or focus
    await expect(reply).toHaveValue("jk hln");
  });
  test("modal activity returns to the shell while a save is pending", async ({ page, biff }) => {
    // Given a held thread resolution in the comments modal
    await openReview(page, biff);
    await holdRequests(page, "pr.resolveThread");
    await page.keyboard.press("Shift+C");
    await page.keyboard.press("r");
    const modal = page.getByRole("dialog", { name: "File comments", exact: true });
    await modal
      .getByRole("button", { name: "Activity: Saving or syncing (1)", exact: true })
      .waitFor();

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

  test("Left returns from a comment-to-code jump to the exact reading side", async ({
    page,
    biff,
  }) => {
    // Given an old-side reading coordinate before opening comments
    await openReview(page, biff);
    await page.keyboard.press("d");
    await page.locator("[data-content] > [data-line]").filter({ hasText: "old value" }).click();
    await page.locator("[data-biff-focused]").filter({ hasText: "old value" }).waitFor();
    // And another file's comment is selected
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();
    // When the reader jumps to its code and goes back
    await page.keyboard.press("g");
    await page.getByLabel("Current file").filter({ hasText: "other.ts" }).waitFor();
    await page.keyboard.press("ArrowLeft");
    // Then the original deletion is revealed and selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("old value");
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

const alias = "example/repo/1";
const pr = { repo: "example/repo", number: 1 };

/** Each file's one-line change from `old value` to `new value`. */
const defaultFiles: Record<string, FileChange> = {
  "src/example.ts": { before: "old value\n", after: "new value\n" },
  "src/other.ts": { before: "old value\n", after: "new value\n" },
};

/** The GitHub IDs of the spec's discussion comments; each root also starts a review thread. */
interface Discussions {
  current: number;
  orphaned: number;
  reply: number;
  missing: number;
  other: number;
}

/** What a test changes about the review: its files or diff, and fields of each discussion comment. */
interface ReviewOptions {
  files?: Record<string, FileChange>;
  /** A hand-written diff, for shapes `files` can't express, such as a rename or a mode change. */
  patch?: string;
  comments?: Partial<Record<keyof Discussions, Partial<CommentInput>>>;
}

/**
 * Open my PR 1 with its discussions, and wait for the viewer to focus a line.
 *
 * The PR is the reader's own, so every comment by someone else starts unread.
 */
async function openReview(
  page: Page,
  biff: Biff,
  options: ReviewOptions = {},
): Promise<Discussions> {
  const ids = await createReview(biff, options);
  await openPage(page);
  return ids;
}

/**
 * Create my PR 1 and five comments on GitHub, in this order:
 *
 * - alice's current comment on `src/example.ts` line 1
 * - bob's outdated comment, once on line 1 of the same file
 * - alice's reply to bob's outdated comment
 * - bob's outdated comment on `src/removed.ts`, a file missing from the diff
 * - alice's current comment on `src/other.ts` line 1
 */
async function createReview(biff: Biff, options: ReviewOptions = {}): Promise<Discussions> {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "File comments fixture",
    author: "reviewer",
    files: options.files ?? defaultFiles,
    ...(options.patch === undefined ? {} : { patch: options.patch }),
  });
  const changes = options.comments ?? {};
  const current = await comment(biff, {
    author: "alice",
    body: "Current discussion",
    path: "src/example.ts",
    line: 1,
    ...changes.current,
  });
  const orphaned = await comment(biff, {
    author: "bob",
    body: "Orphaned discussion",
    path: "src/example.ts",
    originalLine: 1,
    ...changes.orphaned,
  });
  const reply = await comment(biff, {
    author: "alice",
    body: "An older reply",
    inReplyTo: orphaned,
    ...changes.reply,
  });
  const missing = await comment(biff, {
    author: "bob",
    body: "Discussion on a missing file",
    path: "src/removed.ts",
    originalLine: 50,
    ...changes.missing,
  });
  const other = await comment(biff, {
    author: "alice",
    body: "Other file discussion",
    path: "src/other.ts",
    line: 1,
    ...changes.other,
  });
  return { current, orphaned, reply, missing, other };
}

/** Add a comment to PR 1 on GitHub, and return its ID. */
async function comment(biff: Biff, fields: Omit<CommentInput, "alias">): Promise<number> {
  return (await biff.fakes.comments.create.mutate({ alias, ...fields })).id;
}

/** Open PR 1 and wait for the comments button and a focused line. */
async function openPage(page: Page): Promise<void> {
  await page.goto("/pr/example/repo/1");
  await page.getByRole("button", { name: /^Comments \(/ }).waitFor();
  await page.locator("[data-biff-focused]").waitFor();
}

/** Mark a review thread resolved on GitHub, by its root comment's ID. */
async function resolveOnGitHub(biff: Biff, root: number): Promise<void> {
  await biff.fakes.threads.update.mutate({ alias, root, resolved: true });
}

/** Whether GitHub has the review thread resolved, by its root comment's ID. */
async function resolvedOnGitHub(biff: Biff, root: number): Promise<boolean | undefined> {
  const github = await biff.fakes.pullRequests.read.query({ alias });
  return github.threads.find((thread) => thread.comments.nodes[0]?.databaseId === root)?.isResolved;
}

/** GitHub's ID for a root comment's review thread. `pr.resolveThread` sends it. */
function threadId(root: number): string {
  return `PRRT_${root}`;
}

/**
 * Save the reader's approval of the hunk at `newLine` in each matching file, as pressing Space does.
 *
 * The server classifies the PR's diff first, as it does when the reader opens it.
 */
async function approveHunk(biff: Biff, newLine: number, path?: string): Promise<void> {
  await loadReview(biff);
  const github = await biff.fakes.pullRequests.read.query({ alias });
  const files = parsePatchFiles(github.patch, undefined, true).flatMap((entry) => entry.files);
  const hunks = (await identifyHunks(files)).filter(
    (hunk) => hunk.newLine === newLine && (path === undefined || hunk.path === path),
  );
  await biff.api.review.saveApprovals.mutate({
    review: pr,
    head: github.activity.head,
    changes: hunks.map((hunk) => ({
      identity: {
        path: hunk.path,
        hash: hunk.hash,
        oldLine: hunk.oldLine,
        newLine: hunk.newLine,
        duplicate: hunk.duplicate,
      },
      reviewed: true,
    })),
  });
}

/** Load PR 1 as the reader's browser would, and wait until the server has classified its diff. */
async function loadReview(biff: Biff): Promise<void> {
  await biff.api.pr.openDiff.query({ pr });
  await expect
    .poll(async () => (await biff.api.review.reconciliation.query({ review: pr })).state)
    .toBe("ready");
}

/**
 * A 40-line file whose first line is `first` and 25th is `target`; the rest read `line 2` and so on.
 *
 * With three lines of context, a change to both gives hunks on lines 1–4 and 22–28, so line 18 is
 * in neither.
 */
function twoHunks(first: string, target: string): string {
  return Array.from({ length: 40 }, (_, index) =>
    index === 0 ? first : index === 24 ? target : `line ${index + 1}`,
  )
    .map((line) => `${line}\n`)
    .join("");
}

/** A 20-line file whose last line is `last`; the rest read `line 1` and so on. */
function twentyLines(last: string): string {
  return Array.from({ length: 20 }, (_, index) => (index === 19 ? last : `line ${index + 1}`))
    .map((line) => `${line}\n`)
    .join("");
}

/** Focus by identity so reply and resolution tests do not depend on the thread's sorted position. */
async function focusOrphanedThread(page: Page) {
  await page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }).focus();
}
