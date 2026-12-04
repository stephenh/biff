import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import type { Conversation } from "../../shared/types";
import { createTwoFilesPatch } from "diff";
import { identifyChanges } from "../../shared/changeProgress";
import { parseInput } from "../../src/patches";
import {
  cachedRead,
  holdUntil,
  fakeApi,
  prReviewFixture,
  rejectWith,
  serveContents,
  type ApiHandlers,
} from "./fixtures/fakeApi";
import { activity } from "./fixtures/activity";

test.describe("File comments", () => {
  let browser: Browser;
  let page: Page;
  let api: ApiHandlers;
  let conversation: Conversation;
  let resolutionWrites: { id: string; resolved: boolean }[];
  let commentReads: string[];
  test.beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    });
  });
  test.afterAll(async () => {
    await browser.close();
  });
  test.afterEach(async () => {
    await page.close();
  });
  test.beforeEach(async () => {
    page = await browser.newPage({ baseURL: "http://127.0.0.1:5173", reducedMotion: "reduce" });
    const patch = ["src/example.ts", "src/other.ts"]
      .map(
        (path) =>
          `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old value\n+new value\n`,
      )
      .join("");
    resolutionWrites = [];
    commentReads = [];
    conversation = {
      comments: [],
      reviews: [],
      inline: [
        {
          id: 1,
          path: "src/example.ts",
          line: 1,
          side: "RIGHT",
          body: "Current discussion",
          user: { login: "alice" },
          html_url: "",
        },
        {
          id: 2,
          path: "src/example.ts",
          line: null,
          original_line: 1,
          side: "RIGHT",
          body: "Orphaned discussion",
          user: { login: "bob" },
          html_url: "",
        },
        {
          id: 3,
          in_reply_to_id: 2,
          body: "An older reply",
          user: { login: "alice" },
          html_url: "",
        },
        {
          id: 4,
          path: "src/removed.ts",
          line: null,
          original_line: 50,
          side: "RIGHT",
          body: "Discussion on a missing file",
          user: { login: "bob" },
          html_url: "",
        },
        {
          id: 5,
          path: "src/other.ts",
          line: 1,
          side: "RIGHT",
          body: "Other file discussion",
          user: { login: "alice" },
          html_url: "",
        },
      ],
    };
    for (const comment of conversation.inline.filter((comment) => !comment.in_reply_to_id)) {
      comment.reviewThread = {
        id: `thread-${comment.id}`,
        resolved: false,
        canResolve: true,
        canReopen: true,
      };
    }
    await page.route("**/api/**", (route) => route.fulfill({ json: [] }));
    api = await fakeApi(page, {
      "pr.review": () =>
        prReviewFixture({
          pr: {
            title: "File comments fixture",
            user: { login: "author" },
            head: { sha: "a".repeat(40) },
            base: { sha: "b".repeat(40) },
          },
          commit: "all",
          commits: [],
          patch,
        }),
      "pr.conversation": () => cachedRead(conversation),
      "pr.resolveThread": (input) => {
        const root = conversation.inline.find(
          (comment) => !comment.in_reply_to_id && comment.reviewThread?.id === input.id,
        )!;
        const target = root.reviewThread!;
        const resolved = input.complete
          ? target.resolved || (root.user.login === conversation.viewer && target.canResolve)
          : input.resolved!;
        if (!input.complete || resolved !== target.resolved)
          resolutionWrites.push({ id: input.id, resolved });
        target.resolved = resolved;
        if (resolved || input.complete)
          commentReads = [...new Set([...commentReads, ...(input.keys ?? [])])];
        return { ...conversation, version: 1, commentReads };
      },
      "review.commentReads": () => commentReads,
      "review.saveCommentReads": (input) => {
        commentReads = [...new Set([...commentReads, ...input.keys])];
        return commentReads;
      },
    });
    await page.goto("/pr/example/repo/1");
    await page.getByRole("button", { name: /^Comments \(/ }).waitFor();
    await page.locator("[data-biff-focused]").waitFor();
  });

  test("the shared file bar keeps the review controls in order", async () => {
    // Given a loaded PR
    // When the file controls are shown
    // Then symbols, freeze, follow-ups and comments keep their reading order; Reviewed and hunk progress live in the file rail
    await expect(page.getByRole("navigation", { name: "File review controls" })).toHaveText(
      "SymbolsFreezeFollow-ups (0)Comments (2/4)",
    );
  });

  test("current and orphaned comments stay together under their file", async () => {
    // Given current and outdated discussions on the same line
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

  test("comments on files absent from the patch remain accessible", async () => {
    // Given a discussion on a file absent from the diff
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

  test("C opens file comments rather than the line composer", async () => {
    // Given a selected diff line
    // When Shift+C is pressed
    await page.keyboard.press("Shift+C");

    // Then only the file comments dialog opens
    await expect(page.getByRole("dialog")).toHaveAccessibleName("File comments");
  });

  test("j and k move focus between threads", async () => {
    // Given review-wide comments focused on the first current thread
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

  test("Enter focuses the orphaned thread's first unread message", async () => {
    // Given the orphaned thread is selected
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await focusOrphanedThread(page);

    // When the thread is opened
    await page.keyboard.press("Enter");

    // Then Enter can explicitly acknowledge the displayed thread
    // The first unread message takes focus; Space acknowledges it and advances.
    await expect(page.locator("[data-comment-message][data-selected]")).toBeFocused();
  });

  test("Enter opens the selected thread's reply composer", async () => {
    // Given an orphaned thread is focused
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

  test("replying uses the orphaned root comment rather than its reused line", async () => {
    // Given the orphaned thread's reply composer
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
      replyTo: 2,
    });
  });

  test("Escape returns from a thread to its position in file comments", async () => {
    // Given an open thread inside file comments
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

  test("opening from another file focuses that file's comments", async () => {
    // Given the second file is selected
    await page.keyboard.press("l");
    await page.getByRole("button", { name: "Comments (1/4)", exact: true }).waitFor();

    // When file comments opens
    await page.keyboard.press("Shift+C");

    // Then the second file's thread receives focus
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }),
    ).toBeFocused();
  });

  test("orphaned threads do not acquire a gutter badge on a reused line", async () => {
    // Given current and outdated discussions both name line one
    // When the current diff renders
    // Then only the current comment contributes to its line badge
    await expect(page.locator("[data-biff-comments]")).toHaveAttribute(
      "title",
      "1 unread · 1 comment",
    );
  });

  test("Enter navigates into the thread without opening another dialog", async () => {
    // Given an orphaned thread selected in file comments
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    await focusOrphanedThread(page);

    // When the reader navigates into the thread
    await page.keyboard.press("Enter");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).waitFor();

    // Then file comments remains the only modal
    await expect(page.locator("dialog[open]")).toHaveCount(1);
  });

  test("the Back action returns to the selected thread", async () => {
    // Given an orphaned thread open inside file comments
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

  test("Back retains an unsent reply when the thread is reopened", async () => {
    // Given an unsent reply in an orphaned thread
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

  test("thread navigation shortcuts remain ordinary text while replying", async () => {
    // Given a focused reply box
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

  test("failed background replies retain their text when the thread reopens", async () => {
    // Given a thread whose reply will be rejected
    rejectWith(api, "pr.postComment", "Reply rejected");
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

  test("replies are indented beneath their root comment", async () => {
    // Given a file with a multi-message thread
    // When its comments list opens
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    const thread = page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" });
    const root = await thread.locator(":scope > .file-comment-message").boundingBox();
    const reply = await thread.locator(".file-comment-replies .file-comment-message").boundingBox();

    // Then the reply is visibly nested beneath the root
    expect(reply!.x).toBeGreaterThan(root!.x);
  });

  test("file navigation occupies seventy percent of the shared bar", async () => {
    // Given the loaded file bar
    // When its navigation area is measured
    const bar = await page
      .getByRole("region", { name: "File navigation", exact: true })
      .boundingBox();
    const files = await page.locator(".file-navigation").boundingBox();

    // Then files occupy the left seventy percent of the available width
    expect(files!.width / bar!.width).toBeCloseTo(0.7, 2);
  });

  test("file stats share the file selector's row", async () => {
    // Given file navigation and review controls
    // When their row positions are measured
    const files = await page.locator(".file-navigation").boundingBox();
    const stats = await page
      .getByRole("navigation", { name: "File review controls", exact: true })
      .boundingBox();

    // Then review controls no longer consume a separate row
    expect(stats!.y).toEqual(files!.y);
  });

  test("the repo and PR number beneath the title link to GitHub", async () => {
    // Given a loaded PR
    // When the metadata beneath its title is shown
    const link = page
      .locator(".review-metadata")
      .getByRole("link", { name: "example/repo #1", exact: true });

    // Then the metadata opens the same PR on GitHub
    await expect(link).toHaveAttribute("href", "https://github.com/example/repo/pull/1");
  });

  test("the comments list omits file-path headings and the current-file label", async () => {
    // Given a loaded PR with comments across files
    // When file comments opens
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();

    // Then only the modal title is rendered as a heading
    await expect(
      page.getByRole("dialog", { name: "File comments", exact: true }).getByRole("heading"),
    ).toHaveText(["File comments"]);
  });

  test("the comment count and shortcuts sit above the comments", async () => {
    // Given file comments is open
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();

    // When the summary and comments positions are measured
    const tools = await page.locator(".file-comments-tools").boundingBox();
    const body = await page.locator(".file-comments-body").boundingBox();

    // Then the count and shortcuts appear before the scrollable comments
    expect(tools!.y + tools!.height).toBeLessThanOrEqual(body!.y);
  });

  test("r resolves the selected GitHub thread instead of opening a reply", async () => {
    // Given an orphaned thread selected in the list
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    await focusOrphanedThread(page);

    // When resolve is pressed
    await page.keyboard.press("r");
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
    ).toHaveAttribute("data-resolved", "");

    // Then GitHub receives the original thread ID and explicit resolved state
    await expect.poll(() => resolutionWrites).toEqual([{ id: "thread-2", resolved: true }]);
  });

  test("resolving a thread collapses its message bodies", async () => {
    // Given an orphaned discussion with a reply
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

  test("u leaves the selected resolved thread unchanged in the list", async () => {
    // Given a resolved orphaned discussion
    conversation.inline[1].reviewThread!.resolved = true;
    await page.reload();
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await focusOrphanedThread(page);

    // When unresolve is pressed
    await page.keyboard.press("u");

    // Then the original discussion remains resolved
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
    ).toHaveAttribute("data-resolved", "");
  });

  test("Enter opens a collapsed resolved thread for reading", async () => {
    // Given a resolved orphaned discussion
    conversation.inline[1].reviewThread!.resolved = true;
    await page.reload();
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

  test("r resolves a drilled-in thread without discarding its reply draft", async () => {
    // Given an open orphaned thread and an unsent reply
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

  test("u unresolves a drilled-in thread", async () => {
    // Given a resolved thread opened for reading
    conversation.inline[1].reviewThread!.resolved = true;
    await page.reload();
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await focusOrphanedThread(page);
    await page.keyboard.press("Enter");
    // And focus is outside the reply box
    await page.getByRole("button", { name: "Back to file comments", exact: true }).focus();

    // When unresolve is pressed
    await page.keyboard.press("u");
    await page.getByRole("button", { name: "Resolve thread", exact: true }).waitFor();

    // Then the existing GitHub thread is explicitly reopened
    await expect.poll(() => resolutionWrites).toEqual([{ id: "thread-2", resolved: false }]);
  });

  test("rejected resolution leaves the thread expanded", async () => {
    // Given GitHub will reject resolving the thread
    rejectWith(api, "pr.resolveThread", "Cannot resolve this thread");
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

  test("resolution shortcuts respect GitHub permissions", async () => {
    // Given the current thread cannot be resolved by this user
    conversation.inline[0].reviewThread!.canResolve = false;
    await page.reload();
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();

    // When resolve is pressed
    await page.keyboard.press("r");

    // Then no GitHub write is attempted
    expect(resolutionWrites).toEqual([]);
  });

  test("resolving collapses the thread before its background request finishes", async () => {
    // Given a resolution request held by the server
    const held = Promise.withResolvers<void>();
    holdUntil(api, "pr.resolveThread", held.promise);
    // And an orphaned thread selected in file comments
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    await focusOrphanedThread(page);

    try {
      // When resolve is pressed while the server is still waiting
      await page.keyboard.press("r");
      await activity(page, "Activity: Saving or syncing (1)").waitFor();

      // Then the selected thread is already collapsed
      await expect(
        page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
      ).toHaveAttribute("data-resolved", "");
    } finally {
      held.resolve();
      await activity(page, "Activity: Saved").waitFor();
    }
  });

  test("unresolving expands the thread before its background request finishes", async () => {
    // Given a resolved thread and a held unresolve request
    conversation.inline[1].reviewThread!.resolved = true;
    await page.reload();
    const held = Promise.withResolvers<void>();
    holdUntil(api, "pr.resolveThread", held.promise);
    // And the thread is opened from its collapsed row
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await focusOrphanedThread(page);
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Back to file comments", exact: true }).focus();

    try {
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
    } finally {
      held.resolve();
      await activity(page, "Activity: Saved").waitFor();
    }
  });

  test("another thread can save while the first is still pending", async () => {
    // Given the first thread's resolution request is held
    const held = Promise.withResolvers<void>();
    const resolve = api["pr.resolveThread"];
    api["pr.resolveThread"] = async (input) => {
      if (input.id === "thread-1") await held.promise;
      return resolve(input);
    };
    // And file comments is focused on that thread
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();

    try {
      // When the reader resolves it, moves down, and resolves the next thread
      await page.keyboard.press("r");
      await page.keyboard.press("j");
      await page.keyboard.press("r");

      // Then the file's next thread, the orphaned one, can reach the server independently
      await expect.poll(() => resolutionWrites).toEqual([{ id: "thread-2", resolved: true }]);
    } finally {
      held.resolve();
      await activity(page, "Activity: Saved").waitFor();
    }
  });

  test("reopening a thread shows immediately while its resolution is still pending", async () => {
    // Given the first write is held by the server
    const held = Promise.withResolvers<void>();
    holdUntil(api, "pr.resolveThread", held.promise);
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Back to file comments", exact: true }).focus();

    try {
      // When the reader resolves and immediately reopens the same thread
      await page.keyboard.press("r");
      await page.keyboard.press("u");
      await page.keyboard.press("Escape");

      // Then the thread is open again before either request completes
      await expect(
        page.locator(".file-comment-thread").filter({ hasText: "Current discussion" }),
      ).not.toHaveAttribute("data-resolved", "");
    } finally {
      held.resolve();
      await activity(page, "Activity: Saved").waitFor();
    }
  });

  test("reopening the modal retains a pending optimistic change", async () => {
    // Given a held resolution request
    const held = Promise.withResolvers<void>();
    holdUntil(api, "pr.resolveThread", held.promise);
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    // And a thread has been optimistically resolved
    await page.keyboard.press("r");

    try {
      // When the comments modal is closed and reopened, its count already reflecting the resolution
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: /^Comments \(/ }).click();

      // Then the unresolved server snapshot does not undo the pending collapse
      await expect(
        page.locator(".file-comment-thread").filter({ hasText: "Current discussion" }),
      ).toHaveAttribute("data-resolved", "");
    } finally {
      held.resolve();
      await activity(page, "Activity: Saved").waitFor();
    }
  });

  test("failed background saves have a working retry", async () => {
    // Given the first resolution attempt will fail
    let attempts = 0;
    const resolve = api["pr.resolveThread"];
    api["pr.resolveThread"] = (input) => {
      if (++attempts === 1) throw new Error("Temporary save failure");
      return resolve(input);
    };
    // And the reader has attempted to resolve a thread
    await page.keyboard.press("Shift+C");
    await page.keyboard.press("r");
    await activity(page, "Activity: 1 operation needs attention").click();
    await page.getByText("Temporary save failure", { exact: true }).waitFor();

    // When Retry is clicked
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await activity(page, "Activity: Saved").waitFor();

    // Then the failed resolve is retried and persisted
    expect(resolutionWrites).toEqual([{ id: "thread-1", resolved: true }]);
  });

  test("background failures remain visible after navigating away", async () => {
    // Given a held request that will fail
    const held = Promise.withResolvers<void>();
    api["pr.resolveThread"] = async () => {
      await held.promise;
      throw new Error("Save failed after leaving");
    };
    // And a resolution has been started
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    await page.keyboard.press("r");

    try {
      // When the reader closes the modal and navigates away before completion
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Biff menu", exact: true }).click();
      await page.getByRole("link", { name: "Working Copies", exact: true }).click();
    } finally {
      held.resolve();
    }

    // Then the app shell retains the failed save and its retry action
    await activity(page, "Activity: 1 operation needs attention").click();
    // Other entries, such as seen-hunk history, may be listed too.
    await expect(
      page.locator(".activity-entry").filter({ hasText: "Save failed after leaving" }),
    ).toHaveText("Thread src/example.ts:1Save failed after leavingRetry");
  });

  test("a refresh failure does not roll back an acknowledged save", async () => {
    // Given the resolution can save but its follow-up refresh will fail
    api["pr.conversation"] = () => {
      throw new Error("Refresh unavailable");
    };
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();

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

  test("unsaved work is protected from an accidental browser reload", async () => {
    // Given a held background write
    const held = Promise.withResolvers<void>();
    holdUntil(api, "pr.resolveThread", held.promise);
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    await page.keyboard.press("r");

    try {
      // When the browser checks whether it can unload the app
      // Then the pending write requests an unsaved-work warning
      await expect
        .poll(() =>
          page.evaluate(
            () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
          ),
        )
        .toEqual(true);
    } finally {
      held.resolve();
      await activity(page, "Activity: Saved").waitFor();
    }
  });

  test("orphaned threads follow current threads from all files", async () => {
    // Given current discussions on two files and orphaned discussions on existing and missing files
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

  test("j reclaims diff focus after closing file comments", async () => {
    // Given a comments button that regained focus after its modal closed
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

  test("k clears focus from other toolbar buttons", async () => {
    // Given a toolbar button has keyboard focus
    await page.getByRole("button", { name: "Find in review", exact: true }).focus();

    // When the reader moves up in the diff
    await page.keyboard.press("k");

    // Then the reading surface takes keyboard focus
    await expect(
      page.getByRole("main", { name: "Diff reading surface", exact: true }),
    ).toBeFocused();
  });

  test("Space reviews the hunk after j resumes reading", async () => {
    // Given the reader closed the comments modal and returned to line navigation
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

  test("Space still activates a deliberately focused comments button", async () => {
    // Given keyboard focus is intentionally on the comments button
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).focus();

    // When Space is used without resuming diff navigation
    await page.keyboard.press("Space");

    // Then native button activation remains available
    await expect(page.getByRole("dialog", { name: "File comments", exact: true })).toBeVisible();
  });

  test("saving a GitHub reply selects the next thread before the response", async () => {
    // Given a reply whose GitHub request is held
    const held = Promise.withResolvers<void>();
    holdUntil(api, "pr.postComment", held.promise);
    // And a reply composed inside file comments
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Save this in the background");

    try {
      // When the reply is submitted
      await page.getByRole("button", { name: "Save as Comment", exact: true }).click();

      // Then the next thread is ready inside the still-open file-comments browser
      await expect(
        page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
      ).toBeFocused();
    } finally {
      held.resolve();
      await activity(page, "Activity: Saved").waitFor();
    }
  });

  test("a new inline comment closes immediately while saving", async () => {
    // Given a line without an existing thread and a held publication request
    conversation.inline = [];
    await page.reload();
    await page.getByRole("button", { name: "Comments (0/0)", exact: true }).waitFor();
    const held = Promise.withResolvers<void>();
    api["pr.postInlineComment"] = async (input) => {
      await held.promise;
      return { ...input.comment, id: 99, user: { login: "me" }, html_url: "" };
    };
    // And a new inline comment
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("c");
    await page
      .getByRole("combobox", { name: "Inline comment", exact: true })
      .fill("A new background comment");

    try {
      // When it is submitted
      await page.getByRole("button", { name: "Save as Comment", exact: true }).click();

      // Then the composer closes before GitHub responds
      await expect(page.locator("dialog[open]")).toHaveCount(0);
    } finally {
      held.resolve();
      await activity(page, "Activity: Saved").waitFor();
    }
  });

  test("a GitHub reply retries with the original submission ID and text", async () => {
    // Given a publication that fails once
    const attempts: { id: string | undefined; body: unknown }[] = [];
    const post = api["pr.postComment"];
    api["pr.postComment"] = (input) => {
      attempts.push({ id: input.submissionId, body: { body: input.body, replyTo: input.replyTo } });
      if (attempts.length === 1) throw new Error("Publication interrupted");
      return post(input);
    };
    // And a reply is submitted from file comments
    await page.getByRole("button", { name: "Comments (2/4)", exact: true }).click();
    await page.keyboard.press("Enter");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Do not lose or duplicate this reply");
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await activity(page, /Activity: .*attention/).click();
    await page.getByText("Publication interrupted", { exact: true }).waitFor();

    // When the background error is retried
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await activity(page, "Activity: Saved").waitFor();

    // Then the same immutable submission is retried
    expect(attempts).toEqual([
      { id: expect.any(String), body: { body: "Do not lose or duplicate this reply", replyTo: 1 } },
      attempts[0],
    ]);
  });

  test("an old background completion does not clear a newer reply draft", async () => {
    // Given a submitted reply whose response is held
    const held = Promise.withResolvers<void>();
    holdUntil(api, "pr.postComment", held.promise);
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("First reply");
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    // And the reader has opened the thread again and typed different text
    await page.locator(".file-comment-thread").filter({ hasText: "Current discussion" }).click();
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Keep this newer draft");

    // When the older publication succeeds
    held.resolve();
    await activity(page, "Activity: Saved").waitFor();

    // Then the newer text remains in its open composer
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveValue(
      "Keep this newer draft",
    );
  });
  test("a neighboring file's unread badge opens its file comments", async () => {
    // Given the first file is selected and the neighboring file has an unread thread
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
  test("resolving acknowledges the root comment and every reply", async () => {
    // Given an unread thread with a root comment and a reply
    await page.keyboard.press("Shift+C");
    await focusOrphanedThread(page);
    const receipt = page.waitForRequest((request) =>
      request.url().includes("/api/trpc/pr.resolveThread"),
    );

    // When the reader explicitly resolves the thread
    await page.keyboard.press("r");

    // Then both displayed comments receive durable read receipts
    expect((await receipt).postDataJSON()).toMatchObject({
      id: "thread-2",
      resolved: true,
      keys: ["github:2", "github:3"],
    });
  });

  test("resolving clears unread state before background saves complete", async () => {
    // Given held resolution and read requests
    const held = Promise.withResolvers<void>();
    holdUntil(api, "pr.resolveThread", held.promise);
    holdUntil(api, "review.saveCommentReads", held.promise);
    // And an unread thread selected in the unread-only list
    await page.keyboard.press("Shift+C");
    await page.getByRole("checkbox", { name: /^Unread/ }).check();
    await focusOrphanedThread(page);

    try {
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
    } finally {
      held.resolve();
      await activity(page, "Activity: Saved").waitFor();
    }
  });
  test("Space resolves a GitHub thread started by the reader", async () => {
    // Given the reader authored the first thread
    conversation.viewer = "alice";
    await page.reload();
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Shift+C");

    // When the reader completes that thread
    await page.keyboard.press("Space");

    // Then GitHub receives the resolution
    await expect.poll(() => resolutionWrites).toEqual([{ id: "thread-1", resolved: true }]);
  });

  test("Space advances while the reader's GitHub resolution is pending", async () => {
    // Given the reader's resolution request is held
    conversation.viewer = "alice";
    await page.reload();
    await page.locator("[data-biff-focused]").waitFor();
    const held = Promise.withResolvers<void>();
    holdUntil(api, "pr.resolveThread", held.promise);
    await page.keyboard.press("Shift+C");

    try {
      // When Space completes the first thread
      await page.keyboard.press("Space");

      // Then focus advances before GitHub acknowledges the save
      await expect(
        page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
      ).toBeFocused();
    } finally {
      held.resolve();
      await activity(page, "Activity: Saved").waitFor();
    }
  });

  test("Space does not resolve someone else's thread when the reader only replied", async () => {
    // Given Bob started the thread and the reader Alice replied
    conversation.viewer = "alice";
    await page.reload();
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Shift+C");
    await focusOrphanedThread(page);

    // When the reader marks the thread read and advances
    await page.keyboard.press("Space");

    // Then the GitHub thread remains unresolved
    expect(resolutionWrites).toEqual([]);
  });
  test("g jumps from a comment to its file", async () => {
    // Given another file's thread selected in the review-wide list
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When the reader goes to its code
    await page.keyboard.press("g");

    // Then that file becomes the active reading surface
    await expect(page.getByLabel("Current file")).toHaveText("other.ts");
  });

  test("g returns keyboard focus to the code", async () => {
    // Given a current thread selected in file comments
    await page.keyboard.press("Shift+C");

    // When the reader goes to its code
    await page.keyboard.press("g");

    // Then the diff has keyboard focus outside the modal
    await expect(page.getByRole("main", { name: "Diff reading surface" })).toBeFocused();
  });
  test("g focuses an already-reviewed later hunk in another file", async () => {
    // Given a comment on the reviewed second hunk of another file
    conversation.inline.find((comment) => comment.id === 5)!.line = 20;
    const patch = ["src/example.ts", "src/other.ts"]
      .map(
        (path) =>
          `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old first\n+new first\n@@ -20 +20 @@\n-old target\n+new target\n`,
      )
      .join("");
    const blocks = await identifyChanges(parseInput(patch, false));
    api["review.approvals"] = () =>
      blocks
        .filter((block) => block.path === "src/other.ts" && block.newLine === 20)
        .map((block) => ({ ...block, head: "a".repeat(40), reviewedAt: "now" }));
    api["pr.review"] = () =>
      prReviewFixture({
        pr: {
          title: "Later hunk",
          user: { login: "author" },
          head: { sha: "a".repeat(40) },
          base: { sha: "b".repeat(40) },
        },
        patch,
      });
    await page.reload();
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When jumping across files to the comment
    await page.keyboard.press("g");

    // Then the comment's line is focused rather than the first hunk
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "20");
  });
  test("g reveals a comment line omitted from the patch context", async () => {
    // Given a current comment between distant hunks
    conversation.inline[0].line = 12;
    const oldFile = {
      name: "src/example.ts",
      contents: Array.from({ length: 30 }, (_, index) => `const line${index + 1} = 0;\n`).join(""),
    };
    const newFile = {
      ...oldFile,
      contents: oldFile.contents
        .replace("line1 = 0", "line1 = 1")
        .replace("line30 = 0", "line30 = 1"),
    };
    const patch = createTwoFilesPatch(
      oldFile.name,
      newFile.name,
      oldFile.contents,
      newFile.contents,
    );
    api["pr.review"] = () =>
      prReviewFixture({
        pr: {
          title: "Omitted context",
          user: { login: "author" },
          head: { sha: "a".repeat(40) },
          base: { sha: "b".repeat(40) },
        },
        patch,
      });
    serveContents(api, () => ({ oldFile, newFile }));
    await page.reload();
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Shift+C");

    // When jumping to its code
    await page.keyboard.press("g");

    // Then the omitted source line is revealed and focused
    await expect(page.locator("[data-biff-focused]")).toHaveText("const line12 = 0;");
  });
  test("a deferred import render cannot undo a comment jump into a hydrated file", async () => {
    // Given a file with folded imports, a first unreviewed hunk, and a later reviewed comment
    conversation.inline[0].line = 90;
    const oldFile = {
      name: "src/example.ts",
      contents:
        [
          "import {",
          "  useState,",
          '} from "react";',
          ...Array.from({ length: 107 }, (_, index) => `const line${index + 4} = 0;`),
        ].join("\n") + "\n",
    };
    const newFile = {
      ...oldFile,
      contents: oldFile.contents
        .replace("useState,", "useMemo,")
        .replace("line78 = 0", "line78 = 1")
        .replace("line90 = 0", "line90 = 1"),
    };
    const patch =
      createTwoFilesPatch(oldFile.name, newFile.name, oldFile.contents, newFile.contents) +
      createTwoFilesPatch("src/other.ts", "src/other.ts", "old value\n", "new value\n");
    const blocks = await identifyChanges(parseInput(patch, false));
    api["review.approvals"] = () =>
      blocks
        .filter((block) => block.newLine === 90)
        .map((block) => ({ ...block, head: "a".repeat(40), reviewedAt: "now" }));
    api["pr.review"] = () =>
      prReviewFixture({
        pr: {
          title: "Hydrated imports",
          user: { login: "author" },
          head: { sha: "a".repeat(40) },
          base: { sha: "b".repeat(40) },
        },
        patch,
      });
    serveContents(api, (path) => {
      if (path !== oldFile.name) throw new Error("No source fixture");
      return { oldFile, newFile };
    });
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

  test("g jumps from an outdated comment to the closest hunk in another file", async () => {
    // Given an outdated comment between the current hunks of another file
    conversation.inline.find((comment) => comment.id === 5)!.line = null;
    conversation.inline.find((comment) => comment.id === 5)!.original_line = 18;
    const patch = ["src/example.ts", "src/other.ts"]
      .map(
        (path) =>
          `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old first\n+new first\n@@ -20 +20 @@\n-old target\n+new target\n`,
      )
      .join("");
    await loadCommentJumpPatch(page, api, patch);
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When the reader goes to its code
    await page.keyboard.press("g");

    // Then the closest current hunk is focused in that file
    await expect(
      page.getByRole("main", { name: "Diff reading surface" }).locator("[data-biff-focused]"),
    ).toHaveText("new target");
  });

  test("Go to code follows an outdated comment's renamed file", async () => {
    // Given an outdated comment recorded under the file's previous name
    const comment = conversation.inline.find((comment) => comment.id === 5)!;
    comment.path = "src/old-other.ts";
    comment.line = null;
    comment.original_line = 100;
    const patch =
      "diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old value\n+new value\n" +
      "diff --git a/src/old-other.ts b/src/other.ts\nsimilarity index 50%\nrename from src/old-other.ts\nrename to src/other.ts\n--- a/src/old-other.ts\n+++ b/src/other.ts\n@@ -20 +20 @@\n-old renamed\n+new renamed\n";
    await loadCommentJumpPatch(page, api, patch);
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When the button is used for a coordinate beyond the current file's end
    await page.getByRole("button", { name: "Go to code", exact: true }).click();

    // Then navigation reaches the renamed file's closest line
    await expect(page.locator("[data-biff-focused]")).toHaveText("new renamed");
  });

  test("g from an outdated thread preserves its reply draft", async () => {
    // Given an outdated thread open with an unsent reply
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

  test("g stays in comments when an outdated file is absent from the review", async () => {
    // Given an outdated discussion whose file disappeared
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

  test("g opens an outdated comment's file even without text hunks", async () => {
    // Given an outdated comment on a file now showing only a mode change
    conversation.inline.find((comment) => comment.id === 5)!.line = null;
    conversation.inline.find((comment) => comment.id === 5)!.original_line = 50;
    const patch =
      "diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old value\n+new value\n" +
      "diff --git a/src/other.ts b/src/other.ts\nold mode 100644\nnew mode 100755\n";
    await loadCommentJumpPatch(page, api, patch);
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When going to its code
    await page.keyboard.press("g");

    // Then the file still opens without requiring a line target
    await expect(page.getByLabel("Current file")).toHaveText("other.ts");
  });

  test("g reveals the nearest deletion for an outdated old-side comment", async () => {
    // Given an outdated old-side comment beyond the current deletion block
    conversation.inline[1].side = "LEFT";
    conversation.inline[1].original_line = 100;
    await loadCommentJumpPatch(
      page,
      api,
      "diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old start\n+new start\n@@ -10,2 +10 @@\n-old first\n-old last\n+new value\n",
    );
    await page.keyboard.press("Shift+C");
    await focusOrphanedThread(page);

    // When going to its code
    await page.keyboard.press("g");

    // Then the closest deletion is revealed and focused
    await expect(page.locator("[data-biff-focused]")).toHaveText("old last");
  });

  test("review-wide comments retain best-effort navigation for outdated lines", async () => {
    // Given an outdated comment between two current hunks
    conversation.inline[1].original_line = 18;
    await loadCommentJumpPatch(
      page,
      api,
      "diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old first\n+new first\n@@ -20 +20 @@\n-old target\n+new target\n",
    );
    // And the review-wide modal is open rather than the viewer's file modal
    await page.goto("/pr/example/repo/1?comments=unread");
    await focusOrphanedThread(page);

    // When the reader goes to its code through the review owner
    await page.keyboard.press("g");

    // Then the viewer receives an approximate target, not a nonexistent exact line
    await expect(page.locator("[data-biff-focused]")).toHaveText("new target");
  });

  test("thread navigation works while the unread checkbox has focus", async () => {
    // Given file comments with a non-typing checkbox focused
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page.getByRole("checkbox", { name: /^Unread/ }).focus();

    // When the reader resumes navigation without clearing focus
    await page.keyboard.press("j");

    // Then the next thread is focused
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }),
    ).toBeFocused();
  });

  test("Space still toggles the focused unread checkbox", async () => {
    // Given the native unread checkbox has focus
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    const checkbox = page.getByRole("checkbox", { name: /^Unread/ });
    await checkbox.focus();

    // When Space activates the checkbox
    await page.keyboard.press("Space");

    // Then native activation is retained rather than acknowledging the selected thread
    await expect(checkbox).toBeChecked();
  });

  test("embedded message navigation works from the outer dialog's help", async () => {
    // Given a multi-message thread open inside file comments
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

  test("embedded reply editors still accept navigation letters as text", async () => {
    // Given a reply editor focused inside an embedded GitHub thread
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page.keyboard.press("Enter");
    const reply = page.getByRole("combobox", { name: "Thread reply", exact: true });
    await reply.focus();

    // When the reader types shortcut letters
    await page.keyboard.type("jk hln");

    // Then the draft receives every letter without moving selection or focus
    await expect(reply).toHaveValue("jk hln");
  });
  test("modal activity returns to the shell while a save is pending", async () => {
    // Given a held thread resolution in the comments modal
    const held = Promise.withResolvers<void>();
    holdUntil(api, "pr.resolveThread", held.promise);
    await page.keyboard.press("Shift+C");
    await page.keyboard.press("r");
    const modal = page.getByRole("dialog", { name: "File comments", exact: true });
    await modal
      .getByRole("button", { name: "Activity: Saving or syncing (1)", exact: true })
      .waitFor();

    try {
      // When the modal closes before the request completes
      await page.keyboard.press("Escape");

      // Then its pending work is owned by the shell header
      await expect(page.locator(".review-navigation > .activity-slot")).toHaveAttribute(
        "data-activity-state",
        "saving",
      );
    } finally {
      held.resolve();
    }
  });

  test("Escape closes activity without closing its parent dialog", async () => {
    // Given the activity panel open inside the comments modal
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

  test("question-mark help belongs to the nested activity panel", async () => {
    // Given focus in an activity panel inside a native modal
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
  test("thread previews use the same reading size for roots and replies", async () => {
    // Given current and outdated discussions with a reply
    // When the comments browser opens
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    // Then preview prose keeps its reading size at every thread depth
    expect(
      await page
        .locator(".file-comment-message > .markdown-text")
        .evaluateAll((messages) => messages.map((message) => getComputedStyle(message).fontSize)),
    ).toEqual(["16px", "16px", "16px"]);
  });

  test("reply composers use the review prose reading size", async () => {
    // Given the comments browser
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    // When a thread opens for reply
    await page.keyboard.press("Enter");
    // Then composing is as readable as the published comment
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveCSS(
      "font-size",
      "16px",
    );
  });

  test("Left returns from a comment-to-code jump to the exact reading side", async () => {
    // Given an old-side reading coordinate before opening comments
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

  test("j navigates after clicking resolve while the save is pending", async () => {
    // Given a held resolution request in Review comments
    const held = Promise.withResolvers<void>();
    holdUntil(api, "pr.resolveThread", held.promise);
    await page.goto("/pr/example/repo/1?comments=unread");
    const modal = page.getByRole("dialog", { name: "Review comments", exact: true });
    await modal.locator(".file-comment-thread").filter({ hasText: "Current discussion" }).focus();
    try {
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
    } finally {
      held.resolve();
      await activity(page, "Activity: Saved").waitFor();
    }
  });

  test("k navigates after a clicked resolution has saved", async () => {
    // Given an orphaned thread selected in Review comments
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

/** Focus by identity so reply and resolution tests do not depend on the thread's sorted position. */
async function focusOrphanedThread(page: Page) {
  await page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }).focus();
}

/** Replace only the review diff so navigation tests keep the same discussion fixtures. */
async function loadCommentJumpPatch(page: Page, api: ApiHandlers, patch: string) {
  api["pr.review"] = () =>
    prReviewFixture({
      pr: {
        title: "Outdated comment navigation",
        user: { login: "author" },
        head: { sha: "a".repeat(40) },
        base: { sha: "b".repeat(40) },
      },
      patch,
    });
  await page.reload();
  await page.locator("[data-biff-focused]").waitFor();
}
