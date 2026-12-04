import { readFile } from "node:fs/promises";
import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import type { ReviewThread, Discussion } from "../../shared/discussion";
import type { ReviewSession } from "../../shared/reviewSession";
import type { ReviewId } from "../../server/reviewStore";
import {
  holdUntil,
  localReviewFixture,
  fakeApi,
  rejectWith,
  type ApiHandlers,
} from "./fixtures/fakeApi";
import { activity } from "./fixtures/activity";

test.describe("Line comments", () => {
  let browser: Browser;
  let page: Page;
  let api: ApiHandlers;
  let threads: ReviewThread[];
  let readKeys: string[];
  let discussionVersion: number;

  test.beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    });
  });
  test.afterEach(async () => {
    await page.close();
  });
  test.afterAll(async () => {
    await browser.close();
  });
  test.beforeEach(async () => {
    page = await browser.newPage({
      baseURL: "http://127.0.0.1:5173",
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });
    const patch = await readFile(new URL("../../fixtures/demo.diff", import.meta.url), "utf8");
    const workspace = { id: "fixture", name: "fixture", path: "/fixture" };
    const revision = {
      commit_id: "a".repeat(40),
      change_id: "qwerty",
      description: "Comment fixture",
    };
    readKeys = [];
    discussionVersion = 0;
    threads = [
      {
        id: "thread",
        anchor: {
          path: "src/reviews.ts",
          line: 3,
          endLine: 3,
          side: "RIGHT",
          commitId: revision.commit_id,
          excerpt: "",
        },
        resolved: false,
        humanSequence: 0,
        messages: [
          {
            id: "first",
            sequence: 1,
            author: "agent",
            body: "Can we use a named constant here?",
            createdAt: "2026-10-17T12:00:00Z",
          },
        ],
      },
    ];

    /** Every change bumps the discussion version, but only resolving changes a thread; replies are not added. */
    function changed(): Discussion {
      discussionVersion++;
      return discussion();
    }
    function discussion(): Discussion {
      return { identity: { id: "fixture", closed: false }, threads, version: discussionVersion };
    }
    api = await fakeApi(page, {
      "workspaces.review": () =>
        localReviewFixture({
          workspace,
          selected: revision,
          patch,
          identity: { id: "fixture", closed: false },
        }),
      "review.discussion": () => discussion(),
      "review.createThread": () => changed(),
      "review.replyToThread": () => changed(),
      "review.changeThreadMessage": () => changed(),
      "review.publishThread": () => changed(),
      "review.resolveLocalThread": (input) => {
        const target = threads.find((thread) => thread.id === input.threadId);
        if (target) target.resolved = input.resolved;
        return changed();
      },
      "review.commentReads": () => readKeys,
      "review.saveCommentReads": (input) => {
        readKeys = [...new Set([...readKeys, ...input.keys])];
        return readKeys;
      },
    });
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
  });

  test("selecting and hovering lines never shows an add-comment button", async () => {
    // Given a selected code line
    const row = page.locator('[data-content] > [data-line-index="4,3"]');
    await row.click();

    // When the pointer moves over another line
    await page.locator('[data-content] > [data-line-index="5,4"]').hover();

    // Then adding comments remains a keyboard-only action
    await expect(page.getByRole("button", { name: /^Add comment on line/ })).toHaveCount(0);
  });

  test("the unread gutter count opens its thread", async () => {
    // Given an unread comment on line three
    const badge = page.getByRole("button", { name: "1 unread comment on line 3", exact: true });

    // When its gutter count is clicked
    await badge.click();

    // Then the comment composer opens
    await expect(page.getByRole("dialog")).toBeVisible();
  });

  test("c opens a comment on the selected line", async () => {
    // Given a selected code line without a thread
    await page.locator('[data-content] > [data-line-index="4,3"]').click();

    // When the comment shortcut is pressed
    await page.keyboard.press("c");

    // Then the comment composer opens
    await expect(page.getByRole("dialog")).toBeVisible();
  });

  test("explicitly acknowledged comments stay read after reload", async () => {
    // Given an unread thread
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    await page.getByRole("button", { name: "Mark comment read", exact: true }).click();
    await page.getByRole("button", { name: "1 comment on line 3", exact: true }).waitFor();

    // When the review is reloaded
    await page.reload();

    // Then its gutter displays the total instead of an unread count
    await expect(
      page.getByRole("button", { name: "1 comment on line 3", exact: true }),
    ).toHaveCount(1);
  });

  test("new replies count as unread without recounting older messages", async () => {
    // Given a thread whose original message has been read
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    await page.getByRole("button", { name: "Mark comment read", exact: true }).click();
    await page.getByRole("button", { name: "1 comment on line 3", exact: true }).waitFor();

    // And an agent adds a reply
    threads[0].messages.push({
      id: "reply",
      sequence: 2,
      author: "agent",
      body: "Updated the constant.",
      createdAt: "2026-10-17T12:01:00Z",
    });

    // When the review loads the reply
    await page.reload();

    // Then only the new reply is counted as unread
    await expect(
      page.getByRole("button", { name: "1 unread comment on line 3", exact: true }),
    ).toHaveAttribute("title", "1 unread · 2 comments");
  });

  test("c opens the selected line's existing thread", async () => {
    // Given a selected line with an unread thread
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).waitFor();
    await page.locator('[data-content] > [data-line-index="3,2"]').click();

    // When the comment shortcut is pressed
    await page.keyboard.press("c");

    // Then the existing comment is shown instead of a new-thread composer
    await expect(
      page.getByRole("dialog").getByText("Can we use a named constant here?", { exact: true }),
    ).toBeVisible();
  });

  test("file comments includes local threads from an old snapshot", async () => {
    // Given a local thread whose anchor belongs to an older commit
    threads[0].anchor.commitId = "b".repeat(40);
    await page.reload();

    // When file comments opens
    await page.getByRole("button", { name: /^Comments \(/ }).click();

    // Then the old thread is labeled as orphaned
    await expect(page.locator(".file-comment-thread .comment-outdated").first()).toHaveText(
      "Outdated",
    );
  });

  test("file comments replies to the original local thread", async () => {
    // Given a local thread anchored to an older snapshot
    threads[0].anchor.commitId = "b".repeat(40);
    await page.reload();
    // And its reply composer is opened from file comments
    await page.getByRole("button", { name: /^Comments \(/ }).click();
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
      threadId: "thread",
      body: "Please keep this change",
    });
  });

  test("local threads open within the existing file-comments modal", async () => {
    // Given file comments is open on a local review
    await page.getByRole("button", { name: /^Comments \(/ }).click();

    // When the reader opens its thread
    await page.keyboard.press("Enter");
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).waitFor();

    // Then no second modal is opened
    await expect(page.locator("dialog[open]")).toHaveCount(1);
  });

  test("Back retains a local reply draft", async () => {
    // Given a local reply entered from file comments
    await page.getByRole("button", { name: /^Comments \(/ }).click();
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

  test("r resolves and collapses the selected local thread", async () => {
    // Given a local thread selected in file comments
    await page.getByRole("button", { name: /^Comments \(/ }).click();

    // When resolve is pressed
    await page.keyboard.press("r");

    // Then the local thread is shown as resolved
    await expect(page.locator(".file-comment-thread")).toHaveAttribute("data-resolved", "");
  });

  test("u leaves a collapsed local thread unchanged in the list", async () => {
    // Given an already resolved local thread
    threads[0].resolved = true;
    await page.reload();
    await page.getByRole("button", { name: /^Comments \(/ }).click();

    // When unresolve is pressed
    await page.keyboard.press("u");

    // Then its row remains resolved
    await expect(page.locator(".file-comment-thread")).toHaveAttribute("data-resolved", "");
  });

  test("r resolves a drilled-in local thread without closing it", async () => {
    // Given a local thread open inside file comments
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page.keyboard.press("Enter");
    // And focus is outside the reply box
    await page.getByRole("button", { name: "Back to file comments", exact: true }).focus();

    // When resolve is pressed
    await page.keyboard.press("r");

    // Then the same thread can be unresolved from within the detail view
    await expect(page.getByRole("button", { name: "Unresolve thread", exact: true })).toBeVisible();
  });

  test("u unresolves a drilled-in local thread", async () => {
    // Given a resolved local thread opened for reading
    threads[0].resolved = true;
    await page.reload();
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page.keyboard.press("Enter");
    // And focus is outside the reply box
    await page.getByRole("button", { name: "Back to file comments", exact: true }).focus();

    // When unresolve is pressed
    await page.keyboard.press("u");

    // Then the existing thread is open again
    await expect(page.getByRole("button", { name: "Resolve thread", exact: true })).toBeVisible();
  });

  test("comment dialogs expose their own collapsed keyboard help", async () => {
    // Given a standalone comment dialog
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Close comment thread", exact: true }).focus();

    // When the reader requests the dialog's shortcuts
    await page.keyboard.press("?");

    // Then its close shortcut is shown
    await expect(dialog.getByRole("button", { name: "Esc shortcut", exact: true })).toBeVisible();
  });

  test("closing file comments with X retains the embedded reply draft", async () => {
    // Given an unsent reply inside file comments
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page
      .getByRole("textbox", { name: "Thread reply", exact: true })
      .fill("Keep this draft after closing");

    // When the reader closes the whole dialog and reopens it
    await page.getByRole("button", { name: "Close file comments", exact: true }).click();
    await page.getByRole("button", { name: /^Comments \(/ }).click();

    // Then the embedded reply still has its draft
    await expect(page.getByRole("textbox", { name: "Thread reply", exact: true })).toHaveValue(
      "Keep this draft after closing",
    );
  });

  test("the outer X respects an embedded composer's pending save", async () => {
    // Given an embedded reply whose save request is held
    let release: (() => void) | undefined;
    api["review.replyToThread"] = async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      throw new Error("Save failed");
    };
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page.keyboard.press("Enter");
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("Pending reply");

    // When the reply is submitted
    await page.getByRole("button", { name: "Save locally", exact: true }).click();

    // Then closing cannot unmount the pending save's error feedback
    try {
      await expect(
        page.getByRole("button", { name: "Close file comments", exact: true }),
      ).toBeDisabled();
    } finally {
      release?.();
    }
  });

  test("c keeps a new comment's source line above the composer", async () => {
    // Given a selected line near the bottom of the reading surface
    await positionBottomLine(page, api);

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

  test("c keeps an existing thread's source line above its dialog", async () => {
    // Given an existing thread on a line near the bottom of the reading surface
    threads[0].anchor.line = 60;
    threads[0].anchor.endLine = 60;
    await positionBottomLine(page, api);

    // When its existing thread opens through the c shortcut
    await page.keyboard.press("c");
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).waitFor();

    // Then the thread box leaves the entire source line visible
    await expect(page.locator("[data-biff-focused]")).toBeVisible();
    const lineBottom = await page
      .locator("[data-biff-focused]")
      .evaluate((element) => element.getBoundingClientRect().bottom);
    const dialog = await page.getByRole("dialog").boundingBox();
    expect(dialog!.y - lineBottom).toBeGreaterThanOrEqual(7);
  });

  test("short viewports retain a visible source line when commenting", async () => {
    // Given a shorter window with a selected line at the bottom
    await page.setViewportSize({ width: 1440, height: 600 });
    await positionBottomLine(page, api);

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

  test("comment placement animates with the line while keeping it unobscured", async () => {
    // Given a bottom-of-viewport line with normal animation preferences
    await positionBottomLine(page, api);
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

  test("opening and closing a thread leaves it unread", async () => {
    // Given an unread conversation
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();

    // When the reader closes it without acknowledging
    await page.keyboard.press("Escape");

    // Then no receipt was written
    expect(readKeys).toEqual([]);
  });

  test("Space acknowledges optimistically while navigation stays available", async () => {
    // Given a read request held by the server
    const pending = Promise.withResolvers<void>();
    holdUntil(api, "review.saveCommentReads", pending.promise);
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();

    // When Space acknowledges and Escape closes before completion
    await expect(page.locator('[data-comment-message][data-selected="true"]')).toBeFocused();
    await page.keyboard.press("Space");
    await page.keyboard.press("Escape");

    // Then the gutter updates without waiting for persistence
    try {
      await expect(
        page.getByRole("button", { name: "1 comment on line 3", exact: true }),
      ).toBeVisible();
    } finally {
      pending.resolve();
    }
  });

  test("a failed acknowledgement rolls back and can retry after closing", async () => {
    // Given a thread with an unsent reply and a failing read request
    let fail = true;
    const saveReads = api["review.saveCommentReads"];
    api["review.saveCommentReads"] = (input) => {
      if (fail) throw new Error("Read receipt failed");
      return saveReads(input);
    };
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("Keep this draft");
    await page.getByRole("button", { name: "Mark comment read", exact: true }).click();
    await activity(page, /Activity: .*attention/).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).waitFor();

    // When the reader retries from persistent background feedback
    fail = false;
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the same exact message becomes durably read
    await expect.poll(() => readKeys).toEqual(["local:first"]);
  });

  test("a reply arriving during acknowledgement remains unread with its draft intact", async () => {
    // Given a held read receipt and an unsent reply
    const pending = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const saveReads = api["review.saveCommentReads"];
    api["review.saveCommentReads"] = async (input) => {
      started.resolve();
      await pending.promise;
      return saveReads(input);
    };
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("Still composing");
    await page.getByRole("button", { name: "Mark comment read", exact: true }).click();
    await started.promise;

    // When a new message arrives before the saved snapshot is acknowledged
    threads[0].messages.push({
      id: "later",
      sequence: 2,
      author: "agent",
      body: "Another question",
      createdAt: "2026-10-17T12:01:00Z",
    });
    discussionVersion++;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByText("Another question", { exact: true }).waitFor();
    pending.resolve();
    await expect.poll(() => readKeys).toEqual(["local:first"]);

    // Then the new message still needs an explicit acknowledgement
    await expect(
      page.getByRole("button", { name: "1 unread comment on line 3", exact: true }),
    ).toHaveAttribute("title", "1 unread · 2 comments");
    await expect(page.getByRole("textbox", { name: "Thread reply", exact: true })).toHaveValue(
      "Still composing",
    );
  });

  test("a shared gutter previews both roots before opening a thread", async () => {
    // Given two distinct threads at the same coordinate
    await addSecondThread(page, threads);

    // When the shared gutter is clicked
    await page.getByRole("button", { name: "2 threads on line 3", exact: true }).click();

    // Then the chooser shows separate roots without mounting a composer
    await expect(page.locator(".line-thread-preview")).toHaveText([
      "Can we use a named constant here?",
      "Should this return a boolean?",
    ]);
    await expect(page.locator(".comment-overlay, .comment-detail")).toHaveCount(0);
    expect(readKeys).toEqual([]);
  });

  test("c and j choose the second root before Enter opens its composer", async () => {
    // Given a focused source line with two separate threads
    await addSecondThread(page, threads);
    await page
      .locator("[data-content] > [data-line]")
      .filter({ hasText: "const PAGE_SIZE = 50;" })
      .click();

    // When choosing the second root from the keyboard
    await page.keyboard.press("c");
    await page.getByRole("dialog", { name: "Choose comment thread" }).waitFor();
    await page.keyboard.press("j");
    await page.keyboard.press("Enter");

    // Then only the chosen thread appears in the dialog
    await expect(page.locator(".comment-overlay .markdown-text")).toHaveText([
      "Should this return a boolean?",
    ]);
    await expect(page.getByRole("dialog", { name: "Choose comment thread" })).toHaveCount(0);
  });

  test("Escape dismisses the chooser and returns focus to its gutter", async () => {
    // Given a chooser opened from the shared gutter
    await addSecondThread(page, threads);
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

  test("file comments lists same-line roots separately without a detail switcher", async () => {
    // Given two independent roots on the same line
    await addSecondThread(page, threads);
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await expect(page.locator(".file-comment-thread")).toHaveCount(2);

    // When the second root is opened from the list
    await page
      .locator(".file-comment-thread")
      .filter({ hasText: "Should this return a boolean?" })
      .click();

    // Then detail contains only that thread, with no sibling-thread buttons
    await expect(page.locator(".comment-detail .markdown-text")).toHaveText([
      "Should this return a boolean?",
    ]);
    await expect(page.getByRole("navigation", { name: "Threads on this line" })).toHaveCount(0);
  });
  test("rapid Space acknowledgements retain both messages while the first save is held", async () => {
    // Given two unread messages and a held receipt request
    threads[0].messages.push({
      id: "second",
      sequence: 2,
      author: "agent",
      body: "Second question",
      createdAt: "2026-10-17T12:01:00Z",
    });
    await page.reload();
    const pending = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const saveReads = api["review.saveCommentReads"];
    api["review.saveCommentReads"] = async (input) => {
      started.resolve();
      await pending.promise;
      return saveReads(input);
    };
    await page.getByRole("button", { name: "2 unread comments on line 3", exact: true }).click();

    // When both messages are read before the first save completes
    await expect(page.locator("[data-comment-message]").first()).toBeFocused();
    await page.keyboard.press("Space");
    await started.promise;
    await expect(page.locator("[data-comment-message]").nth(1)).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.getByRole("button", { name: "Comment read", exact: true })).toHaveCount(2);
    pending.resolve();

    // Then both receipts are durable
    await expect.poll(() => readKeys).toEqual(["local:first", "local:second"]);
  });

  test("j and k select comments without acknowledging them", async () => {
    // Given two unread messages
    threads[0].messages.push({
      id: "second",
      sequence: 2,
      author: "agent",
      body: "Second question",
      createdAt: "2026-10-17T12:01:00Z",
    });
    await page.reload();
    await page.getByRole("button", { name: "2 unread comments on line 3", exact: true }).click();

    // When moving forward and back before reading the first comment
    await expect(page.locator("[data-comment-message]").first()).toBeFocused();
    await page.keyboard.press("j");
    await expect(page.locator("[data-comment-message]").nth(1)).toBeFocused();
    await page.keyboard.press("k");
    await expect(page.locator("[data-comment-message]").first()).toBeFocused();
    await page.keyboard.press("Space");

    // Then only the first message has a receipt
    await expect.poll(() => readKeys).toEqual(["local:first"]);
  });

  test("own messages are read and only own messages expose editing", async () => {
    // Given an agent question and the user's reply
    threads[0].messages.push({
      id: "mine",
      sequence: 2,
      author: "user",
      body: "My answer",
      createdAt: "2026-10-17T12:01:00Z",
    });
    await page.reload();

    // When opening their thread
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();

    // Then edit controls and read status respect ownership
    await expect(
      page
        .locator("[data-comment-message]")
        .first()
        .getByRole("button", { name: "Edit", exact: true }),
    ).toHaveCount(0);
    await expect(
      page
        .locator("[data-comment-message]")
        .nth(1)
        .getByRole("button", { name: "Edit", exact: true }),
    ).toBeVisible();
    await expect(
      page
        .locator("[data-comment-message]")
        .nth(1)
        .getByRole("button", { name: "Comment read", exact: true }),
    ).toHaveCount(0);
  });

  test("reading shortcuts leave a reply editor untouched", async () => {
    // Given a focused reply editor in an unread thread
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    const reply = page.getByRole("textbox", { name: "Thread reply", exact: true });
    await reply.focus();

    // When typing navigation keys and a space
    await page.keyboard.type("j k");

    // Then typing neither navigates nor acknowledges comments
    await expect(reply).toHaveValue("j k");
    expect(readKeys).toEqual([]);
  });
  test("a failed acknowledgement stays retryable after reading another comment", async () => {
    // Given two unread messages and a first receipt that fails
    threads[0].messages.push({
      id: "second",
      sequence: 2,
      author: "agent",
      body: "Second question",
      createdAt: "2026-10-17T12:01:00Z",
    });
    await page.reload();
    let fail = true;
    const saveReads = api["review.saveCommentReads"];
    api["review.saveCommentReads"] = (input) => {
      if (fail) throw new Error("Read receipt failed");
      return saveReads(input);
    };
    await page.getByRole("button", { name: "2 unread comments on line 3", exact: true }).click();
    await expect(page.locator("[data-comment-message]").first()).toBeFocused();
    await page.keyboard.press("Space");
    await activity(page, /Activity: .*attention/).waitFor();

    // And the next comment is read after connectivity recovers
    fail = false;
    await page.keyboard.press("Space");
    await expect.poll(() => readKeys).toEqual(["local:second"]);

    // When the failed receipt is retried from Activity
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then both messages are read
    await expect.poll(() => [...readKeys].sort()).toEqual(["local:first", "local:second"]);
  });
  test("Space in the list reads every message and advances before the save completes", async () => {
    // Given a multi-message thread followed by a second thread
    threads[0].messages.push({
      id: "reply",
      sequence: 2,
      author: "agent",
      body: "Another question",
      createdAt: "2026-10-17T12:01:00Z",
    });
    await addSecondThread(page, threads);
    const held = Promise.withResolvers<void>();
    holdUntil(api, "review.saveCommentReads", held.promise);
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await expect(page.locator(".file-comment-thread").first()).toBeFocused();

    // When Space completes the first thread
    await page.keyboard.press("Space");
    try {
      // Then focus advances and the row is read without opening detail or waiting for persistence
      await expect(page.locator(".file-comment-thread").nth(1)).toBeFocused();
      await expect(
        page.locator(".file-comment-thread").first().getByText("Unread", { exact: true }),
      ).toHaveCount(0);
      await expect(page.locator(".comment-detail")).toHaveCount(0);
    } finally {
      held.resolve();
    }
    await expect.poll(() => readKeys).toEqual(["local:first", "local:reply"]);
  });

  test("message navigation resumes from the thread's help button", async () => {
    // Given a thread with two messages and focus on its header help
    threads[0].messages.push({
      id: "second",
      sequence: 2,
      author: "agent",
      body: "Second question",
      createdAt: "2026-10-17T12:01:00Z",
    });
    await page.reload();
    await page.getByRole("button", { name: "2 unread comments on line 3", exact: true }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Keyboard shortcuts", exact: true })
      .click();

    // When the reader presses j without unfocusing help
    await page.keyboard.press("j");

    // Then the second message takes focus
    await expect(page.locator("[data-comment-message]").nth(1)).toBeFocused();
  });

  test("message navigation resumes from a thread action button", async () => {
    // Given a thread with two messages and focus on its footer action
    threads[0].messages.push({
      id: "second",
      sequence: 2,
      author: "agent",
      body: "Second question",
      createdAt: "2026-10-17T12:01:00Z",
    });
    await page.reload();
    await page.getByRole("button", { name: "2 unread comments on line 3", exact: true }).click();
    await page.getByRole("button", { name: "Resolve thread", exact: true }).focus();

    // When the reader resumes message navigation
    await page.keyboard.press("j");

    // Then the second message takes focus instead of leaving navigation trapped in the footer
    await expect(page.locator("[data-comment-message]").nth(1)).toBeFocused();
  });

  test("thread chooser navigation resumes from its help button", async () => {
    // Given two threads on one line and their chooser focused on header help
    await addSecondThread(page, threads);
    await page.getByRole("button", { name: "2 threads on line 3", exact: true }).click();
    const chooser = page.getByRole("dialog", { name: "Choose comment thread", exact: true });
    await chooser.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();

    // When moving to the next thread without returning focus to a choice
    await page.keyboard.press("j");

    // Then navigation continues after the initially selected thread
    await expect(chooser.locator(".line-thread-choice").nth(1)).toBeFocused();
  });

  test("a local reply reads its displayed messages but not a message arriving during the save", async () => {
    // Given two unread agent messages in the local thread
    threads[0].messages.push({
      id: "second",
      sequence: 2,
      author: "agent",
      body: "Second question",
      createdAt: "2026-10-17T12:01:00Z",
    });
    await page.reload();
    await page.getByRole("button", { name: "2 unread comments on line 3", exact: true }).click();
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("My answer");
    // And the reply save is held
    const pending = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const reply = api["review.replyToThread"];
    api["review.replyToThread"] = async (input) => {
      started.resolve();
      await pending.promise;
      return reply(input);
    };

    // When an agent message arrives while saving the reply
    await page.getByRole("button", { name: "Save locally", exact: true }).click();
    await started.promise;
    threads[0].messages.push({
      id: "later",
      sequence: 3,
      author: "agent",
      body: "A later question",
      createdAt: "2026-10-17T12:02:00Z",
    });
    pending.resolve();

    // Then only the displayed messages have durable receipts
    await expect.poll(() => readKeys).toEqual(["local:first", "local:second"]);
  });

  test("a failed local reply leaves its earlier messages unread", async () => {
    // Given a local reply whose save fails
    rejectWith(api, "review.replyToThread", "Reply unavailable");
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

  test("replying in a collaborative review reads earlier agent messages", async () => {
    // Given a collaborative review using the same local thread
    const snapshot = localReviewFixture({
      workspace: { id: "fixture", name: "fixture", path: "/fixture" },
      selected: { commit_id: "a".repeat(40), change_id: "qwerty", description: "Comment fixture" },
      patch: await readFile(new URL("../../fixtures/demo.diff", import.meta.url), "utf8"),
    });
    const session: ReviewSession = {
      version: 1,
      id: "c0ffee00-0000-4000-8000-000000000001",
      agentSession: "fixture",
      snapshot,
      reviewId: "c".repeat(64) as ReviewId,
      sequence: 1,
      humanSequence: 0,
      acknowledged: 0,
      updatedAt: "2026-10-17T12:00:00Z",
      finished: false,
      threads,
    };
    api["agentReview.get"] = () => session;
    api["agentReview.refresh"] = () => session;
    api["agentReview.reply"] = () => session;
    api["agentReview.commentReads"] = () => readKeys;
    api["agentReview.saveCommentReads"] = (input) => {
      readKeys = [...new Set([...readKeys, ...input.keys])];
      return readKeys;
    };
    await page.goto(`/workspaces/fixture?review=${session.id}`);
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("My answer");

    // When the collaborative reply is saved
    await page.getByRole("button", { name: "Save locally", exact: true }).click();

    // Then its earlier agent message has a durable receipt
    await expect.poll(() => readKeys).toEqual(["local:first"]);
  });

  test("saving a local reply selects the next thread in file comments", async () => {
    // Given two local threads open in file comments
    await addSecondThread(page, threads);
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await page
      .locator(".file-comment-thread")
      .filter({ hasText: "Can we use a named constant here?" })
      .click();
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("My answer");

    // When the local reply is saved
    await page.getByRole("button", { name: "Save locally", exact: true }).click();

    // Then the next thread is ready without reopening file comments
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Should this return a boolean?" }),
    ).toBeFocused();
  });
  test("resolved threads have no inline preview or extra row space", async () => {
    // Given an already resolved local thread
    threads[0].resolved = true;
    // When the file is loaded
    await page.reload();
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).waitFor();
    // Then neither the preview nor its row padding remains
    await expect(page.locator("[data-biff-comment-preview], [data-biff-comment-row]")).toHaveCount(
      0,
    );
  });

  test("resolved threads remain accessible from the gutter", async () => {
    // Given an already resolved local thread
    threads[0].resolved = true;
    await page.reload();
    // When its gutter marker is opened
    await page.getByRole("button", { name: "1 unread comment on line 3", exact: true }).click();
    // Then the resolved discussion can still be read
    await expect(page.locator(".comment-overlay .markdown-text")).toHaveText([
      "Can we use a named constant here?",
    ]);
  });

  test("a mixed line's preview opens the unresolved thread", async () => {
    // Given resolved and unresolved threads sharing a source coordinate
    await addSecondThread(page, threads);
    threads[0].resolved = true;
    await page.reload();
    // When the remaining inline preview is opened
    await page.locator("[data-biff-comment-preview]").click();
    // Then it opens the unresolved root directly
    await expect(page.locator(".comment-overlay .markdown-text")).toHaveText([
      "Should this return a boolean?",
    ]);
  });

  test("resolving a displayed thread removes its existing inline preview", async () => {
    // Given an open thread with an inline preview
    await page.locator("[data-biff-comment-preview]").click();
    // When the thread is resolved
    await page.getByRole("button", { name: "Resolve thread", exact: true }).click();
    // Then the preview and its padding are removed from the existing source rows
    await expect(page.locator("[data-biff-comment-preview], [data-biff-comment-row]")).toHaveCount(
      0,
    );
  });
});

/** Reload two independent roots on one line without changing their source coordinates. */
async function addSecondThread(page: Page, threads: ReviewThread[]) {
  threads.push({
    ...threads[0],
    id: "second-thread",
    messages: [
      {
        id: "second",
        sequence: 2,
        author: "user",
        body: "Should this return a boolean?",
        createdAt: "2026-10-17T12:01:00Z",
      },
    ],
  });
  await page.reload();
  await page.getByRole("button", { name: "2 threads on line 3", exact: true }).waitFor();
}

/** Put a real virtualized source row at the bottom, rather than mocking its geometry. */
async function positionBottomLine(page: Page, api: ApiHandlers) {
  const lines = Array.from(
    { length: 100 },
    (_, index) => `+const line${index + 1} = ${index + 1};`,
  ).join("\n");
  const patch = `diff --git a/src/reviews.ts b/src/reviews.ts\n--- a/src/reviews.ts\n+++ b/src/reviews.ts\n@@ -0,0 +1,100 @@\n${lines}\n`;
  const revision = {
    commit_id: "a".repeat(40),
    change_id: "qwerty",
    description: "Comment placement",
  };
  api["workspaces.review"] = () =>
    localReviewFixture({ selected: revision, patch, identity: { id: "fixture", closed: false } });
  await page.reload();
  await page.locator("[data-biff-focused]").waitFor();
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
