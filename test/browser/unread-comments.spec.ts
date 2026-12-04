import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import type { Conversation } from "../../shared/types";
import { inboxPR, inboxQueue } from "./inbox-fixture";
import {
  cachedRead,
  fakeApi,
  holdUntil,
  prReviewFixture,
  rejectWith,
  type ApiHandlers,
} from "./fixtures/fakeApi";
import { activity, shellActivity } from "./fixtures/activity";

test.describe("Unread comment inbox", () => {
  let browser: Browser;
  let page: Page;
  let api: ApiHandlers;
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
    page = await browser.newPage({ baseURL: "http://127.0.0.1:5173" });
    let keys: string[] = [];
    const pr = {
      title: "My change",
      body: "Description belongs in overview",
      user: { login: "me" },
      head: { sha: "a".repeat(40), ref: "feature" },
      base: { sha: "b".repeat(40), ref: "main" },
    };
    const conversation: Conversation = {
      viewer: "me",
      comments: [
        { id: 3, user: { login: "alice" }, body: "Please update the description", html_url: "" },
      ],
      reviews: [
        {
          id: 4,
          user: { login: "alice" },
          body: "One more concern",
          state: "COMMENTED",
          html_url: "",
        },
      ],
      inline: [
        {
          id: 1,
          path: "file.ts",
          line: 1,
          side: "RIGHT",
          user: { login: "alice" },
          body: "Check this constant",
          html_url: "",
          reviewThread: { id: "T1", resolved: false, canResolve: true, canReopen: true },
        },
      ],
    };
    await page.route("**/api/**", (route) => route.fulfill({ json: [] }));
    // The inbox counts a thread unread until all its messages have read receipts.
    const queue = () =>
      inboxQueue([
        {
          ...inboxPR(1, "My change"),
          repository: { nameWithOwner: "example/repo" },
          author: { login: "me" },
          unreadThreads: ["github:1", "general:3", "review:4"].filter((key) => !keys.includes(key))
            .length,
        },
      ]);
    api = await fakeApi(page, {
      "pr.review": () =>
        prReviewFixture({
          pr,
          commit: "all",
          commits: [],
          patch:
            "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n",
        }),
      "inbox.queue": queue,
      "inbox.refresh": queue,
      "pr.metadata": () =>
        cachedRead({ ...pr, number: 1, html_url: "", state: "open", draft: false }),
      "pr.conversation": () => cachedRead(conversation),
      "pr.resolveThread": (input) => {
        if (!input.complete) conversation.inline[0].reviewThread!.resolved = input.resolved!;
        if (input.resolved || input.complete) keys = [...new Set([...keys, ...(input.keys ?? [])])];
        return { ...conversation, version: 1, commentReads: keys };
      },
      "review.commentReads": () => keys,
      "review.saveCommentReads": (input) => {
        keys = [...new Set([...keys, ...input.keys])];
        return keys;
      },
    });
  });

  test("dashboard badges use the file-comment browser for all kinds of feedback", async () => {
    // Given a PR with general, review-summary, and inline feedback
    await page.goto("/prs");

    // When its unread badge is opened
    await page.getByRole("button", { name: "3 unread threads on PR 1", exact: true }).click();

    // Then the shared browser presents three thread previews, with no overview content
    await expect(
      page
        .getByRole("dialog", { name: "Review comments", exact: true })
        .locator(".file-comment-thread"),
    ).toHaveCount(3);
    await expect(page.getByText("Description belongs in overview", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("combobox", { name: "Review summary", exact: true })).toHaveCount(
      0,
    );
  });

  test("acknowledging general discussion updates the dashboard after dismissal", async () => {
    // Given the PR-wide comment browser over the inbox
    await openInboxComments(page);
    await openThread(page, "Please update the description");

    // When the general conversation is acknowledged and the modal closed
    await page.getByRole("button", { name: "Mark comment read", exact: true }).click();
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();

    // Then only the other two conversations remain unread
    await expect(
      page.getByRole("button", { name: "2 unread threads on PR 1", exact: true }),
    ).toBeVisible();
  });

  test("opening a thread does not acknowledge it", async () => {
    // Given an unread inline discussion
    await openInboxComments(page);
    await openThread(page, "Check this constant");

    // When the reader returns through Back and then dismisses the list
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();

    // Then all conversations still need acknowledgement
    await expect(
      page.getByRole("button", { name: "3 unread threads on PR 1", exact: true }),
    ).toBeVisible();
  });

  test("review author tabs summarize unread conversations", async () => {
    // Given a review author's PR has three conversations to read
    await page.goto("/needs-review");

    // When the author tabs load
    const author = page
      .getByRole("navigation", { name: "Review authors" })
      .getByRole("link", { name: /^me / });

    // Then its badge carries the conversation count
    await expect(author.locator(".unread-thread-badge")).toHaveText("3");
  });

  test("an inbox badge opens comments without navigating or loading the diff", async () => {
    // Given a filtered list with diff requests recorded
    const diffRequests: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/trpc/pr.review")
        diffRequests.push(request.url());
    });
    await page.goto("/needs-review?author=me");
    await page.getByRole("textbox", { name: "Filter PRs" }).fill("My change");

    // When its unread badge opens the conversation list
    await page.getByRole("button", { name: "3 unread threads on PR 1", exact: true }).click();
    await page.locator(".file-comment-thread").first().waitFor();

    // Then the list remains the underlying route and no diff was requested
    await expect(page).toHaveURL("http://127.0.0.1:5173/needs-review?author=me");
    expect(diffRequests).toEqual([]);
  });

  test("Escape returns focus to the badge and preserves the list filter", async () => {
    // Given comments opened over a filtered inbox
    await page.goto("/prs");
    await page.getByRole("textbox", { name: "Filter PRs" }).fill("My change");
    const badge = page.getByRole("button", { name: "3 unread threads on PR 1", exact: true });
    await badge.click();
    await expect(page.locator(".file-comment-thread").first()).toBeFocused();

    // When the reader dismisses with Escape
    await page.keyboard.press("Escape");

    // Then the prior list position remains ready for keyboard navigation
    await expect(badge).toBeFocused();
    await expect(page.getByRole("textbox", { name: "Filter PRs" })).toHaveValue("My change");
  });

  test("closing and reopening a thread retains its unsent reply", async () => {
    // Given a reply draft in a selected thread
    await openInboxComments(page);
    await openThread(page, "Check this constant");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("Keep this reply");

    // When the modal closes and the same thread reopens
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();
    await page.getByRole("button", { name: "3 unread threads on PR 1", exact: true }).click();
    await openThread(page, "Check this constant");

    // Then the original reply text remains available
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveValue(
      "Keep this reply",
    );
  });

  test("a failed background reply can retry after the comment browser closes", async () => {
    // Given a reply request held by the server
    const pending = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const submissions: { body: string; replyTo: number; id: string | undefined }[] = [];
    let fail = true;
    api["pr.postComment"] = async (input) => {
      submissions.push({ body: input.body, replyTo: input.replyTo!, id: input.submissionId });
      started.resolve();
      await pending.promise;
      if (fail) throw new Error("Reply unavailable");
      return { id: 5, body: input.body, user: { login: "me" }, html_url: "" };
    };
    await openInboxComments(page);
    await openThread(page, "Check this constant");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("My reply");

    // When the reader publishes and dismisses the browser before the failed response arrives
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await started.promise;
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    pending.resolve();
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    fail = false;
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then Retry republishes the same immutable submission, not a second comment
    await expect.poll(() => submissions.length).toEqual(2);
    expect(submissions[1]).toEqual(submissions[0]);
    expect(submissions[0].replyTo).toEqual(1);
  });

  test("reading the final thread returns focus to the PR title when its badge disappears", async () => {
    // Given three unread conversations
    await openInboxComments(page);

    // When each thread is acknowledged and the modal closed
    for (const body of [
      "Please update the description",
      "One more concern",
      "Check this constant",
    ]) {
      await openThread(page, body);
      await page.getByRole("button", { name: "Mark comment read", exact: true }).click();
      await page.getByRole("button", { name: "Back to review comments", exact: true }).click();
    }
    await expect(page.locator(".unread-thread-trigger")).toHaveCount(0);
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();

    // Then focus returns to the retained PR row rather than the document body
    await expect(page.getByRole("link", { name: "My change", exact: true })).toBeFocused();
  });

  test("the row menu opens all comments after every thread is read", async () => {
    // Given read receipts covering every conversation
    api["review.commentReads"] = () => ["github:1", "general:3", "review:4"];
    await page.goto("/prs");

    // When Review comments is opened through the row actions
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "Review comments", exact: true }).click();

    // Then read conversations remain available in the same browser
    await expect(page.locator(".file-comment-thread")).toHaveCount(3);
  });

  test("the list retains its scroll position while comments are open", async () => {
    // Given a PR below the fold in a long inbox
    const items = Array.from({ length: 30 }, (_, index) => ({
      ...inboxPR(index + 1, `Change ${index + 1}`),
      repository: { nameWithOwner: "example/repo" },
      author: { login: "me" },
      unreadThreads: 3,
    }));
    api["inbox.queue"] = () => inboxQueue(items);
    await page.goto("/prs");
    const badge = page.getByRole("button", { name: "3 unread threads on PR 20", exact: true });
    await badge.scrollIntoViewIfNeeded();
    const scroll = await page.evaluate(() => window.scrollY);

    // When the reader scrolls over the modal backdrop before dismissing
    await badge.click();
    await page.locator(".file-comment-thread").first().waitFor();
    await page.mouse.move(5, 5);
    await page.mouse.wheel(0, 600);
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();

    // Then the list is still at the same PR
    await expect.poll(() => page.evaluate(() => window.scrollY)).toEqual(scroll);
    await expect(badge).toBeFocused();
  });

  test("PR overview contains metadata and review submission without fetching comments", async () => {
    // Given the inbox with comment requests recorded
    const requests: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/trpc/pr.conversation")
        requests.push(request.url());
    });
    await page.goto("/prs");

    // When PR overview is opened from the row menu
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "PR overview", exact: true }).click();

    // Then metadata and submission are separate from the comment browser
    await expect(
      page
        .getByRole("dialog", { name: "My change" })
        .getByText("Description belongs in overview", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Review summary", exact: true })).toBeVisible();
    expect(requests).toEqual([]);
  });

  test("j, Enter, and Escape navigate the same mounted list and embedded thread", async () => {
    // Given the first thread selected in the review-wide browser
    await openInboxComments(page);
    await expect(page.locator(".file-comment-thread").first()).toBeFocused();

    // When the reader opens the next thread and returns with Escape
    await page.keyboard.press("j");
    await page.keyboard.press("Enter");
    await expect(page.locator('[data-comment-message][data-selected="true"]')).toBeFocused();
    await page.keyboard.press("Escape");

    // Then the same second thread is selected in the original modal
    await expect(page.locator(".file-comment-thread").nth(1)).toBeFocused();
    await expect(page.getByRole("dialog")).toHaveCount(1);
  });

  test("the per-file Entire review scope includes PR discussion and review summaries", async () => {
    // Given the same PR open in the diff viewer
    await page.goto("/pr/example/repo/1");
    await page.getByRole("button", { name: /^Comments \(/ }).click();

    // When the file browser switches to the entire review and opens general discussion
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await expect(page.locator(".file-comment-thread")).toHaveCount(3);
    await openThread(page, "Please update the description");

    // Then it uses the same embedded PR conversation and explicit read control
    await expect(
      page.getByRole("button", { name: "Back to review comments", exact: true }),
    ).toBeVisible();
    await expect(page.locator('[data-comment-message][data-selected="true"]')).toBeFocused();
    await expect(page.getByRole("dialog")).toHaveCount(1);
  });

  test("resolution is optimistic and failures remain retryable after dismissal", async () => {
    // Given a resolution request held by the server
    const pending = Promise.withResolvers<void>();
    let fail = true;
    const resolve = api["pr.resolveThread"];
    api["pr.resolveThread"] = async (input) => {
      await pending.promise;
      if (fail) throw new Error("Resolution unavailable");
      return resolve(input);
    };
    await openInboxComments(page);
    const inline = page.locator(".file-comment-thread").filter({ hasText: "Check this constant" });
    await inline.focus();

    // When resolving updates immediately, then fails after closing
    await page.keyboard.press("r");
    await expect(inline).toHaveAttribute("data-resolved", "");
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();
    pending.resolve();
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    fail = false;
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await page.getByRole("button", { name: "3 unread threads on PR 1", exact: true }).click();
    // While PR metadata loads, a placeholder list shows; the real list then mounts with its own Unread filter.
    await page.locator(".file-comment-thread").first().waitFor();

    // And the now-read thread is inspected in the full list
    await page.getByRole("checkbox", { name: /^Unread/ }).uncheck();

    // Then the retried resolution is retained in the reopened browser
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Check this constant" }),
    ).toHaveAttribute("data-resolved", "");
  });

  test("opening the full diff sends no PR-level read acknowledgement", async () => {
    // Given a PR with requests to its personal-state endpoint recorded
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/trpc/inbox.triage")) writes.push(request.postData() ?? "");
    });

    // When the visible full diff loads and a thread is opened
    await page.goto("/pr/example/repo/1");
    await page.getByRole("button", { name: /^Comments \(/ }).click();
    await openThread(page, "Check this constant");
    await expect(
      page.getByRole("button", { name: "Mark comment read", exact: true }),
    ).toBeVisible();

    // Then navigation has not acknowledged PR activity
    expect(writes).toEqual([]);
  });
  test("GitHub thread reading excludes own replies and restricts edit controls", async () => {
    // Given an unread root, an own reply, and another unread reply in one thread
    api["pr.conversation"] = () =>
      cachedRead({
        viewer: "me",
        comments: [],
        reviews: [],
        inline: [
          {
            id: 1,
            path: "file.ts",
            line: 1,
            user: { login: "alice" },
            body: "Check this constant",
            html_url: "",
          },
          { id: 2, in_reply_to_id: 1, user: { login: "me" }, body: "My reply", html_url: "" },
          {
            id: 5,
            in_reply_to_id: 1,
            user: { login: "alice" },
            body: "Another question",
            html_url: "",
          },
        ],
      });
    await openInboxComments(page);

    // When opening the thread without acknowledging any message
    await openThread(page, "Check this constant");

    // Then only other authors' messages need reading and only the own reply is editable
    await expect(page.getByRole("button", { name: "Mark comment read", exact: true })).toHaveCount(
      2,
    );
    await expect(page.getByRole("button", { name: "Comment read", exact: true })).toHaveCount(0);
    await expect(
      page
        .locator("[data-comment-message]")
        .filter({ has: page.getByRole("button", { name: "Edit", exact: true }) })
        .locator(".markdown-text"),
    ).toHaveText("My reply");
  });
  test("Space reads a whole inbox thread and retains its row while advancing", async () => {
    // Given the unread-only inbox browser
    await openInboxComments(page);
    await expect(page.locator(".file-comment-thread").first()).toBeFocused();

    // When Space marks the first thread done
    await page.keyboard.press("Space");

    // Then its row stays in place and focus advances without opening the thread
    await expect(page.locator(".file-comment-thread")).toHaveCount(3);
    await expect(page.locator(".file-comment-thread").nth(1)).toBeFocused();
    await expect(page.locator(".comment-detail")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "2 unread threads on PR 1", exact: true }),
    ).toHaveCount(1);
  });

  test("a list acknowledgement can retry after the browser closes", async () => {
    // Given a failing read receipt from the unread-only inbox
    let fail = true;
    const saveReads = api["review.saveCommentReads"];
    api["review.saveCommentReads"] = (input) => {
      if (fail) throw new Error("Receipt unavailable");
      return saveReads(input);
    };
    await openInboxComments(page);
    await expect(page.locator(".file-comment-thread").first()).toBeFocused();

    // When Space fails and the user closes the browser before retrying
    await page.keyboard.press("Space");
    // The receipt belongs to the inbox, so the shell reports it behind the open modal.
    await shellActivity(page, /Activity: .*attention/).waitFor();
    await page.keyboard.press("Escape");
    fail = false;
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the retried thread receipt updates the inbox
    await expect(
      page.getByRole("button", { name: "2 unread threads on PR 1", exact: true }),
    ).toBeVisible();
  });
  test("GitHub arrows align after read status and own editing controls", async () => {
    // Given another author's comment followed by an own reply
    api["pr.conversation"] = () =>
      cachedRead({
        viewer: "me",
        comments: [],
        reviews: [],
        inline: [
          {
            id: 1,
            path: "file.ts",
            line: 1,
            user: { login: "alice" },
            body: "Check this constant",
            html_url: "https://github.com/example/repo/pull/1#discussion_r1",
          },
          {
            id: 2,
            in_reply_to_id: 1,
            user: { login: "me" },
            body: "My reply",
            html_url: "https://github.com/example/repo/pull/1#discussion_r2",
          },
        ],
      });
    await openInboxComments(page);

    // When viewing both message headers
    await openThread(page, "Check this constant");
    const arrows = await page
      .locator(".comment-message-actions > a")
      .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().right));
    const unread = await page
      .getByRole("button", { name: "Mark comment read", exact: true })
      .boundingBox();
    const arrow = await page.locator(".comment-message-actions > a").first().boundingBox();

    // Then the arrows share the right edge, after the read indicator
    expect(arrows[0]).toEqual(arrows[1]);
    expect(arrow!.x).toBeGreaterThan(unread!.x + unread!.width);
  });
  test("PR overview renders screenshot tags without executing their HTML attributes", async () => {
    // Given a description with a large screenshot and an untrusted event handler
    api["pr.metadata"] = () =>
      cachedRead({
        number: 1,
        html_url: "",
        state: "open",
        draft: false,
        title: "My change",
        body: 'Before screenshot\n<img width="1600" alt="Updated screen" src="https://github.com/user-attachments/assets/e056a94d-514e-4fe6-af87-25c2d09a1ca0" onload="document.title=\'unsafe\'">\nAfter screenshot',
        user: { login: "me" },
        head: { sha: "a".repeat(40), ref: "feature" },
        base: { sha: "b".repeat(40), ref: "main" },
      });
    await page.route("**/api/github/attachment/e056a94d-514e-4fe6-af87-25c2d09a1ca0", (route) =>
      route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="green"/></svg>',
      }),
    );

    // When the overview opens
    await page.goto("/prs");
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "PR overview", exact: true }).click();
    const image = page.getByRole("img", { name: "Updated screen" });
    await expect(image).toBeVisible();

    // Then the screenshot fits the description and only safe image attributes are rendered
    await expect
      .poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth))
      .toEqual(1600);
    expect(
      await image.evaluate(
        (element) =>
          element.getBoundingClientRect().width <=
          element.parentElement!.getBoundingClientRect().width,
      ),
    ).toEqual(true);
    expect(await image.getAttribute("onload")).toEqual(null);
    await expect(page.locator(".pr-description")).toHaveText(
      "Before screenshot\n\nAfter screenshot",
    );
  });
  test("PR descriptions render GitHub Markdown and discard executable HTML", async () => {
    // Given a description containing common GitHub formatting and untrusted HTML
    api["pr.metadata"] = () =>
      cachedRead({
        number: 1,
        html_url: "",
        state: "open",
        draft: false,
        title: "My change",
        body: '# Summary\n\n**Important** with `code` and [details](https://github.com/example/repo).\n\n- [x] Tested\n\n| Column | Value |\n| --- | --- |\n| Status | Ready |\n\n```ts\nconst ready = true;\n```\n\n<script>alert("unsafe")</script>\n<a href="javascript:alert(1)">Unsafe link</a>',
        user: { login: "me" },
        head: { sha: "a".repeat(40), ref: "feature" },
        base: { sha: "b".repeat(40), ref: "main" },
      });

    // When the overview opens
    await page.goto("/prs");
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "PR overview", exact: true }).click();
    const description = page.locator(".pr-description");

    // Then the description has semantic formatting without executable content
    await expect(description.getByRole("heading", { name: "Summary" })).toBeVisible();
    await expect(description.locator("strong")).toHaveText("Important");
    await expect(description.getByRole("link", { name: "details" })).toHaveAttribute(
      "href",
      "https://github.com/example/repo",
    );
    await expect(description.getByRole("checkbox")).toBeChecked();
    await expect(description.getByRole("checkbox")).toBeDisabled();
    await expect(description.getByRole("cell")).toHaveText(["Status", "Ready"]);
    await expect(description.locator("pre code")).toHaveText("const ready = true;\n");
    await expect(description.locator("script, [href^='javascript:']")).toHaveCount(0);
  });

  test("GitHub comments render Markdown while editing retains the original source", async () => {
    // Given a thread with Markdown in another author's root and my own reply
    const body = "My **formatted** reply with `code`";
    api["pr.conversation"] = () =>
      cachedRead({
        viewer: "me",
        comments: [],
        reviews: [],
        inline: [
          {
            id: 1,
            path: "file.ts",
            line: 1,
            user: { login: "alice" },
            body: "Check **this constant** and [reference](https://github.com/example/repo)",
            html_url: "",
          },
          { id: 2, in_reply_to_id: 1, user: { login: "me" }, body, html_url: "" },
        ],
      });
    await openInboxComments(page);

    // When opening the rendered preview and editing my reply
    await expect(page.locator(".file-comment-thread strong")).toHaveText([
      "alice",
      "this constant",
      "me",
      "formatted",
    ]);
    await expect(page.locator(".file-comment-thread a")).toHaveCount(0);
    await openThread(page, "Check this constant");
    await expect(
      page.locator(".comment-detail").getByRole("link", { name: "reference" }),
    ).toHaveAttribute("href", "https://github.com/example/repo");
    await page.getByRole("button", { name: "Edit", exact: true }).click();

    // Then editing operates on the original Markdown rather than rendered text
    await expect(page.getByLabel("Edit comment", { exact: true })).toHaveValue(body);
  });

  test("g carries an outdated inbox comment to the closest current hunk", async () => {
    // Given an outdated comment between two current hunks
    api["pr.conversation"] = () =>
      cachedRead({
        viewer: "me",
        comments: [],
        reviews: [],
        inline: [
          {
            id: 1,
            path: "file.ts",
            line: null,
            original_line: 18,
            side: "RIGHT",
            user: { login: "alice" },
            body: "Outdated inbox comment",
            html_url: "",
          },
        ],
      });
    // And the review will mount only after leaving the inbox
    api["pr.review"] = () =>
      prReviewFixture({
        pr: {
          title: "My change",
          user: { login: "me" },
          head: { sha: "a".repeat(40) },
          base: { sha: "b".repeat(40) },
        },
        patch:
          "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old first\n+new first\n@@ -20 +20 @@\n-old target\n+new target\n",
      });
    await openInboxComments(page);
    await page
      .locator(".file-comment-thread")
      .filter({ hasText: "Outdated inbox comment" })
      .focus();

    // When going to code from the inbox modal
    await page.keyboard.press("g");

    // Then the new review preserves the best-effort navigation request across the route change
    await expect(page.locator("[data-biff-focused]")).toHaveText("new target");
  });

  test("independent PR comments from the same author have separate cards", async () => {
    // Given two unrelated top-level bot comments
    api["pr.conversation"] = () =>
      cachedRead({
        viewer: "me",
        reviews: [],
        inline: [],
        comments: [
          { id: 3, user: { login: "bot" }, body: "Audit passed", html_url: "" },
          { id: 5, user: { login: "bot" }, body: "Preview deployed", html_url: "" },
        ],
      });

    // When the review comments list opens
    await openInboxComments(page);

    // Then each card contains only its own top-level message
    await expect
      .poll(() =>
        page
          .locator(".file-comment-card")
          .evaluateAll((cards) =>
            cards.map((card) =>
              Array.from(card.querySelectorAll(".markdown-text"), (message) =>
                message.textContent?.trim(),
              ),
            ),
          ),
      )
      .toEqual([["Audit passed"], ["Preview deployed"]]);
  });

  test("acknowledging one top-level PR comment leaves the other unread", async () => {
    // Given two independent unread PR comments
    api["pr.conversation"] = () =>
      cachedRead({
        viewer: "me",
        reviews: [],
        inline: [],
        comments: [
          { id: 3, user: { login: "alice" }, body: "First concern", html_url: "" },
          { id: 5, user: { login: "alice" }, body: "Second concern", html_url: "" },
        ],
      });
    await openInboxComments(page);
    await openThread(page, "First concern");

    // When acknowledging only the first comment and returning to the unread list
    await page.getByRole("button", { name: "Mark comment read", exact: true }).click();
    await page.keyboard.press("Escape");

    // Then the other comment still needs reading
    await expect(
      page
        .locator(".file-comment-card")
        .filter({ has: page.getByText("Unread", { exact: true }) })
        .locator(".markdown-text"),
    ).toHaveText(["Second concern"]);
  });

  test("replying reads every earlier message in that thread only", async () => {
    // Given a thread with two unread messages and one own reply
    api["pr.conversation"] = () =>
      cachedRead({
        viewer: "me",
        comments: [],
        reviews: [],
        inline: [
          {
            id: 1,
            path: "file.ts",
            line: 1,
            user: { login: "alice" },
            body: "Check this constant",
            html_url: "",
          },
          {
            id: 2,
            in_reply_to_id: 1,
            user: { login: "me" },
            body: "My earlier reply",
            html_url: "",
          },
          {
            id: 5,
            in_reply_to_id: 1,
            user: { login: "alice" },
            body: "Another question",
            html_url: "",
          },
        ],
      });
    // And published replies succeed while receipt writes are recorded
    const receipts: string[][] = [];
    api["pr.postComment"] = (input) => ({
      id: 6,
      body: input.body,
      user: { login: "me" },
      html_url: "",
    });
    const saveReads = api["review.saveCommentReads"];
    api["review.saveCommentReads"] = (input) => {
      receipts.push(input.keys);
      return saveReads(input);
    };
    await openInboxComments(page);
    await openThread(page, "Check this constant");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Here is my answer");

    // When the reply is published
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();

    // Then only the earlier messages from other authors in this thread are acknowledged
    await expect.poll(() => receipts).toEqual([["github:1", "github:5"]]);
  });

  test("a reply arriving during publication remains unread", async () => {
    // Given an unread thread and a held publication request
    const inline: Conversation["inline"] = [
      {
        id: 1,
        path: "file.ts",
        line: 1,
        user: { login: "alice" },
        body: "Check this constant",
        html_url: "",
      },
    ];
    api["pr.conversation"] = () => cachedRead({ viewer: "me", comments: [], reviews: [], inline });
    const pending = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    api["pr.postComment"] = async (input) => {
      started.resolve();
      await pending.promise;
      return { id: 6, body: input.body, user: { login: "me" }, html_url: "" };
    };
    await openInboxComments(page);
    await openThread(page, "Check this constant");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("My answer");

    // When another message arrives before publication finishes
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await started.promise;
    inline.push({
      id: 7,
      in_reply_to_id: 1,
      user: { login: "alice" },
      body: "A later question",
      html_url: "",
    });
    const receipt = page.waitForResponse((response) =>
      response.url().includes("/api/trpc/review.saveCommentReads"),
    );
    pending.resolve();
    await receipt;
    // And the updated thread is reopened
    await openThread(page, "Check this constant");

    // Then only the later message still needs reading
    await expect(
      page
        .locator("[data-comment-message]")
        .filter({ has: page.getByRole("button", { name: "Mark comment read", exact: true }) })
        .locator(".markdown-text"),
    ).toHaveText(["A later question"]);
  });

  test("failed replies do not acknowledge messages", async () => {
    // Given an unread thread whose reply cannot be published
    const receipts: string[][] = [];
    rejectWith(api, "pr.postComment", "Reply unavailable");
    const saveReads = api["review.saveCommentReads"];
    api["review.saveCommentReads"] = (input) => {
      receipts.push(input.keys);
      return saveReads(input);
    };
    await openInboxComments(page);
    await openThread(page, "Check this constant");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("Try to answer");

    // When publication fails after the composer closes
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await activity(page, /Activity: .*attention/).waitFor();

    // Then no read receipt was sent
    expect(receipts).toEqual([]);
  });

  test("retrying a reply's read receipt does not publish the reply again", async () => {
    // Given a successful reply followed by a failed read receipt
    let publications = 0;
    let fail = true;
    api["pr.postComment"] = (input) => {
      publications++;
      return { id: 6, body: input.body, user: { login: "me" }, html_url: "" };
    };
    const saveReads = api["review.saveCommentReads"];
    api["review.saveCommentReads"] = (input) => {
      if (fail) throw new Error("Receipt unavailable");
      return saveReads(input);
    };
    await openInboxComments(page);
    await openThread(page, "Check this constant");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("My answer");
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();

    // When the receipt is retried after the browser has closed
    fail = false;
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await page.getByRole("button", { name: "2 unread threads on PR 1", exact: true }).waitFor();

    // Then the acknowledged reply has not been submitted again
    expect(publications).toEqual(1);
  });

  test("replying selects the next inbox thread without waiting for publication", async () => {
    // Given two unread threads and a held reply request
    api["pr.conversation"] = () =>
      cachedRead({
        viewer: "me",
        comments: [],
        reviews: [],
        inline: [
          {
            id: 1,
            path: "file.ts",
            line: 1,
            user: { login: "alice" },
            body: "First question",
            html_url: "",
          },
          {
            id: 5,
            path: "file.ts",
            line: 2,
            user: { login: "alice" },
            body: "Next question",
            html_url: "",
          },
        ],
      });
    const held = Promise.withResolvers<void>();
    api["pr.postComment"] = async (input) => {
      await held.promise;
      return { id: 6, body: input.body, user: { login: "me" }, html_url: "" };
    };
    await openInboxComments(page);
    await openThread(page, "First question");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("My answer");

    // When the reply is submitted
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    try {
      // Then the next thread is selected in the still-open browser while publication is pending
      await expect(
        page.locator(".file-comment-thread").filter({ hasText: "Next question" }),
      ).toBeFocused();
    } finally {
      held.resolve();
    }
  });

  test("replying to the final thread keeps the comments browser open", async () => {
    // Given the final unread thread in the inbox browser
    api["pr.postComment"] = (input) => ({
      id: 6,
      body: input.body,
      user: { login: "me" },
      html_url: "",
    });
    await openInboxComments(page);
    await openThread(page, "Check this constant");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("My answer");

    // When its reply is submitted
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await activity(page, "Activity: Saved").waitFor();

    // Then the final row stays selected instead of dismissing the browser
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Check this constant" }),
    ).toBeFocused();
  });

  test("a new PR comment returns to the existing comments list", async () => {
    // Given a new PR comment composed from the comments browser
    api["pr.postComment"] = (input) => ({
      id: 6,
      body: input.body,
      user: { login: "me" },
      html_url: "",
    });
    await openInboxComments(page);
    await page.getByRole("button", { name: "New PR comment", exact: true }).click();
    await page
      .getByRole("combobox", { name: "Discussion comment", exact: true })
      .fill("One more thought");

    // When the comment is submitted
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();

    // Then the comments list remains available with its original selection
    await expect(page.locator(".file-comment-thread").first()).toBeFocused();
  });

  test("the unread badge shows the Unread filter on while the PR is still loading", async () => {
    // Given a PR whose metadata has not arrived yet
    const metadata = Promise.withResolvers<void>();
    holdUntil(api, "pr.metadata", metadata.promise);
    await page.goto("/prs");

    // When its unread badge is opened
    await page.getByRole("button", { name: "3 unread threads on PR 1", exact: true }).click();

    // Then the loading comment browser already filters to unread threads
    await expect(page.getByRole("checkbox", { name: /^Unread/ })).toBeChecked();
    metadata.resolve();
  });
});

/** Open the inbox's unread-only review browser without navigating away. */
async function openInboxComments(page: Page) {
  await page.goto("/prs");
  await page.getByRole("button", { name: "3 unread threads on PR 1", exact: true }).click();
  await page.locator(".file-comment-thread").first().waitFor();
}

/** Use the same preview entry point as mouse and keyboard users of file comments. */
async function openThread(page: Page, body: string) {
  await page.locator(".file-comment-thread").filter({ hasText: body }).click();
  await page.locator(".comment-detail").waitFor();
}
