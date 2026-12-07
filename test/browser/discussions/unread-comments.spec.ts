import type { Page } from "@playwright/test";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import type { CommentInput, PullRequestInput } from "../../support/testRouter";
import { activity, shellActivity } from "../fixtures/activity";
import { failRequests, holdRequests, recordRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Unread comment inbox", () => {
  test("dashboard badges use the file-comment browser for all kinds of feedback", async ({
    page,
    biff,
  }) => {
    // Given a PR with general, review-summary, and inline feedback
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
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

  test("acknowledging general discussion updates the dashboard after dismissal", async ({
    page,
    biff,
  }) => {
    // Given the PR-wide comment browser over the inbox
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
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

  test("opening a thread does not acknowledge it", async ({ page, biff }) => {
    // Given an unread inline discussion
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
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

  test("review author tabs summarize unread conversations", async ({ page, biff }) => {
    // Given alice's PR, which requests my review, has three answers to my comments to read
    await answerMyComments(biff);
    await syncInbox(biff);
    await page.goto("/needs-review");

    // When the author tabs load
    const author = page
      .getByRole("navigation", { name: "Review authors" })
      .getByRole("link", { name: /^alice / });

    // Then its badge carries the conversation count
    await expect(author.locator(".unread-thread-badge")).toHaveText("3");
  });

  test("an inbox badge opens comments without navigating or loading the diff", async ({
    page,
    biff,
  }) => {
    // Given a filtered list with diff requests recorded
    await answerMyComments(biff);
    await syncInbox(biff);
    const diffRequests: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/trpc/pr.openDiff")
        diffRequests.push(request.url());
    });
    await page.goto("/needs-review?author=alice");
    await page.getByRole("textbox", { name: "Filter PRs" }).fill("My change");

    // When its unread badge opens the conversation list
    await page.getByRole("button", { name: "3 unread threads on PR 1", exact: true }).click();
    await page.locator(".file-comment-thread").first().waitFor();

    // Then the list remains the underlying route and no diff was requested
    await expect(page).toHaveURL("/needs-review?author=alice");
    expect(diffRequests).toEqual([]);
  });

  test("Escape returns focus to the badge and preserves the list filter", async ({
    page,
    biff,
  }) => {
    // Given comments opened over a filtered inbox
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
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

  test("closing and reopening a thread retains its unsent reply", async ({ page, biff }) => {
    // Given a reply draft in a selected thread
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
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

  test("a failed background reply can retry after the comment browser closes", async ({
    page,
    biff,
  }) => {
    // Given a reply request that GitHub holds, then rejects
    await openMyPullRequest(biff);
    const { line } = await createFeedback(biff);
    await syncInbox(biff);
    const submissions = recordRequests(page, "pr.postComment");
    const hold = await biff.fakes.githubHolds.create.mutate({ method: "postComment" });
    const failure = await biff.fakes.githubFailures.create.mutate({
      method: "postComment",
      message: "Reply unavailable",
    });
    await openInboxComments(page);
    await openThread(page, "Check this constant");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("My reply");

    // When the reader publishes and dismisses the browser before the failed response arrives
    const sent = page.waitForRequest((request) => request.url().includes("/pr.postComment"));
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await sent;
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await biff.fakes.githubHolds.delete.mutate(hold);
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    await biff.fakes.githubFailures.delete.mutate(failure);
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then Retry republishes the same immutable submission, not a second comment
    await expect.poll(() => submissions.length).toEqual(2);
    expect(submissions).toMatchObject([{ body: "My reply", replyTo: line }, submissions[0]!]);
  });

  test("reading the final thread returns focus to the PR title when its badge disappears", async ({
    page,
    biff,
  }) => {
    // Given three unread conversations
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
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

  test("the row menu opens all comments after every thread is read", async ({ page, biff }) => {
    // Given read receipts covering every conversation
    await openMyPullRequest(biff);
    const ids = await createFeedback(biff);
    await biff.api.review.saveCommentReads.mutate({
      review: pr,
      keys: [`github:${ids.line}`, `general:${ids.general}`, `review:${ids.review}`],
    });
    await syncInbox(biff);
    await page.goto("/prs");

    // When Review comments is opened through the row actions
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "Review comments", exact: true }).click();

    // Then read conversations remain available in the same browser
    await expect(page.locator(".file-comment-thread")).toHaveCount(3);
  });

  test("the list retains its scroll position while comments are open", async ({ page, biff }) => {
    // Given a PR below the fold in a long inbox, each PR with one unread comment
    for (let number = 1; number <= 30; number++) {
      await openMyPullRequest(biff, {
        alias: `example/repo/${number}`,
        title: `Change ${number}`,
        head: number.toString(16).padStart(40, "0"),
      });
      await biff.fakes.comments.create.mutate({
        alias: `example/repo/${number}`,
        author: "alice",
        body: "Please update the description",
      });
    }
    await syncInbox(biff);
    await page.goto("/prs");
    const badge = page.getByRole("button", { name: "1 unread threads on PR 20", exact: true });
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

  test("PR overview contains metadata and review submission without fetching comments", async ({
    page,
    biff,
  }) => {
    // Given the inbox with comment requests recorded
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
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

  test("j, Enter, and Escape navigate the same mounted list and embedded thread", async ({
    page,
    biff,
  }) => {
    // Given the first thread selected in the review-wide browser
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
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

  test("the per-file Entire review scope includes PR discussion and review summaries", async ({
    page,
    biff,
  }) => {
    // Given the same PR open in the diff viewer
    await openMyPullRequest(biff);
    await createFeedback(biff);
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

  test("resolution is optimistic and failures remain retryable after dismissal", async ({
    page,
    biff,
  }) => {
    // Given a resolution request held on its way to the server
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
    const held = await holdRequests(page, "pr.resolveThread");
    await openInboxComments(page);
    const inline = page.locator(".file-comment-thread").filter({ hasText: "Check this constant" });
    await inline.focus();

    // When resolving updates immediately, then fails after closing
    const sent = page.waitForRequest((request) => request.url().includes("/pr.resolveThread"));
    await page.keyboard.press("r");
    await sent;
    await expect(inline).toHaveAttribute("data-resolved", "");
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();
    await held.fail("Resolution unavailable");
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await unreadBadge(page).click();
    // While the PR overview loads, a placeholder list shows; the real list then mounts with its own Unread filter.
    await page.locator(".file-comment-thread").first().waitFor();

    // And the now-read thread is inspected in the full list
    await page.getByRole("checkbox", { name: /^Unread/ }).uncheck();

    // Then the retried resolution is retained in the reopened browser
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Check this constant" }),
    ).toHaveAttribute("data-resolved", "");
  });

  test("opening the full diff sends no PR-level read acknowledgement", async ({ page, biff }) => {
    // Given a PR with requests to its personal-state endpoint recorded
    await openMyPullRequest(biff);
    await createFeedback(biff);
    const writes = recordRequests(page, "inbox.triage");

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

  test("GitHub thread reading excludes own replies and restricts edit controls", async ({
    page,
    biff,
  }) => {
    // Given an unread root, an own reply, and another unread reply in one thread
    await openMyPullRequest(biff);
    const root = await comment(biff, { body: "Check this constant", path: "file.ts", line: 1 });
    await comment(biff, { author: "reviewer", body: "My reply", inReplyTo: root.id });
    await comment(biff, { body: "Another question", inReplyTo: root.id });
    await syncInbox(biff);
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

  test("Space reads a whole inbox thread and retains its row while advancing", async ({
    page,
    biff,
  }) => {
    // Given the unread-only inbox browser
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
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

  test("a list acknowledgement can retry after the browser closes", async ({ page, biff }) => {
    // Given a failing read receipt from the unread-only inbox
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
    const failing = await failRequests(page, "review.saveCommentReads", "Receipt unavailable");
    await openInboxComments(page);
    await expect(page.locator(".file-comment-thread").first()).toBeFocused();

    // When Space fails and the user closes the browser before retrying
    await page.keyboard.press("Space");
    // The receipt belongs to the inbox, so the shell reports it behind the open modal.
    await shellActivity(page, /Activity: .*attention/).waitFor();
    await page.keyboard.press("Escape");
    await failing.stop();
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the retried thread receipt updates the inbox
    await expect(
      page.getByRole("button", { name: "2 unread threads on PR 1", exact: true }),
    ).toBeVisible();
  });

  test("GitHub arrows align after read status and own editing controls", async ({ page, biff }) => {
    // Given another author's comment followed by an own reply
    await openMyPullRequest(biff);
    const root = await comment(biff, { body: "Check this constant", path: "file.ts", line: 1 });
    await comment(biff, { author: "reviewer", body: "My reply", inReplyTo: root.id });
    await syncInbox(biff);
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

  test("PR overview renders screenshot tags without executing their HTML attributes", async ({
    page,
    biff,
  }) => {
    // Given a description with a large screenshot and an untrusted event handler
    await openMyPullRequest(biff, {
      body: 'Before screenshot\n<img width="1600" alt="Updated screen" src="https://github.com/user-attachments/assets/e056a94d-514e-4fe6-af87-25c2d09a1ca0" onload="document.title=\'unsafe\'">\nAfter screenshot',
    });
    await biff.fakes.attachments.create.mutate({
      id: "e056a94d-514e-4fe6-af87-25c2d09a1ca0",
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="green"/></svg>',
    });
    await syncInbox(biff);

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

  test("PR descriptions render GitHub Markdown and discard executable HTML", async ({
    page,
    biff,
  }) => {
    // Given a description containing common GitHub formatting and untrusted HTML
    await openMyPullRequest(biff, {
      body: '# Summary\n\n**Important** with `code` and [details](https://github.com/example/repo).\n\n- [x] Tested\n\n| Column | Value |\n| --- | --- |\n| Status | Ready |\n\n```ts\nconst ready = true;\n```\n\n<script>alert("unsafe")</script>\n<a href="javascript:alert(1)">Unsafe link</a>',
    });
    await syncInbox(biff);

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

  test("GitHub comments render Markdown while editing retains the original source", async ({
    page,
    biff,
  }) => {
    // Given a thread with Markdown in another author's root and my own reply
    const body = "My **formatted** reply with `code`";
    await openMyPullRequest(biff);
    const root = await comment(biff, {
      body: "Check **this constant** and [reference](https://github.com/example/repo)",
      path: "file.ts",
      line: 1,
    });
    await comment(biff, { author: "reviewer", body, inReplyTo: root.id });
    await syncInbox(biff);
    await openInboxComments(page);

    // When opening the rendered preview and editing my reply
    await expect(page.locator(".file-comment-thread strong")).toHaveText([
      "alice",
      "this constant",
      "reviewer",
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

  test("g carries an outdated inbox comment to the closest current hunk", async ({
    page,
    biff,
  }) => {
    // Given an outdated comment between two current hunks
    await openMyPullRequest(biff, { files: { "file.ts": twoHunks } });
    await comment(biff, { body: "Outdated inbox comment", path: "file.ts", originalLine: 18 });
    // And the review will mount only after leaving the inbox
    await syncInbox(biff);
    await openInboxComments(page);
    await page
      .locator(".file-comment-thread")
      .filter({ hasText: "Outdated inbox comment" })
      .focus();

    // When going to code from the inbox modal
    await page.keyboard.press("g");

    // Then the new review preserves the best-effort navigation request across the route change,
    // landing on line 22, where the second hunk's context starts
    await expect(page.locator("[data-biff-focused]")).toHaveText("line 22");
  });

  test("independent PR comments from the same author have separate cards", async ({
    page,
    biff,
  }) => {
    // Given two unrelated top-level bot comments
    await openMyPullRequest(biff);
    await comment(biff, { author: "bot", body: "Audit passed" });
    await comment(biff, { author: "bot", body: "Preview deployed" });
    await syncInbox(biff);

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

  test("acknowledging one top-level PR comment leaves the other unread", async ({ page, biff }) => {
    // Given two independent unread PR comments
    await openMyPullRequest(biff);
    await comment(biff, { body: "First concern" });
    await comment(biff, { body: "Second concern" });
    await syncInbox(biff);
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

  test("replying reads every earlier message in that thread only", async ({ page, biff }) => {
    // Given a thread with two unread messages and one own reply
    await openMyPullRequest(biff);
    const root = await comment(biff, { body: "Check this constant", path: "file.ts", line: 1 });
    await comment(biff, { author: "reviewer", body: "My earlier reply", inReplyTo: root.id });
    const later = await comment(biff, { body: "Another question", inReplyTo: root.id });
    await syncInbox(biff);
    // And receipt writes are recorded
    const receipts = recordRequests(page, "review.saveCommentReads");
    await openInboxComments(page);
    await openThread(page, "Check this constant");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Here is my answer");

    // When the reply is published
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();

    // Then only the earlier messages from other authors in this thread are acknowledged
    await expect
      .poll(() => receipts.map((receipt) => receipt.keys))
      .toEqual([[`github:${root.id}`, `github:${later.id}`]]);
  });

  test("a reply arriving during publication remains unread", async ({ page, biff }) => {
    // Given an unread thread and a publication that GitHub holds
    await openMyPullRequest(biff);
    const root = await comment(biff, { body: "Check this constant", path: "file.ts", line: 1 });
    await syncInbox(biff);
    const hold = await biff.fakes.githubHolds.create.mutate({ method: "postComment" });
    await openInboxComments(page);
    await openThread(page, "Check this constant");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("My answer");

    // When another message arrives before publication finishes
    const sent = page.waitForRequest((request) => request.url().includes("/pr.postComment"));
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await sent;
    await comment(biff, { body: "A later question", inReplyTo: root.id });
    const receipt = page.waitForResponse((response) =>
      response.url().includes("/api/trpc/review.saveCommentReads"),
    );
    await biff.fakes.githubHolds.delete.mutate(hold);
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

  test("failed replies do not acknowledge messages", async ({ page, biff }) => {
    // Given an unread thread whose reply GitHub rejects
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
    await biff.fakes.githubFailures.create.mutate({
      method: "postComment",
      message: "Reply unavailable",
    });
    const receipts = recordRequests(page, "review.saveCommentReads");
    await openInboxComments(page);
    await openThread(page, "Check this constant");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("Try to answer");

    // When publication fails after the composer closes
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await activity(page, /Activity: .*attention/).waitFor();

    // Then no read receipt was sent
    expect(receipts).toEqual([]);
  });

  test("retrying a reply's read receipt does not publish the reply again", async ({
    page,
    biff,
  }) => {
    // Given a successful reply followed by a failed read receipt
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
    const failing = await failRequests(page, "review.saveCommentReads", "Receipt unavailable");
    await openInboxComments(page);
    await openThread(page, "Check this constant");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("My answer");
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();

    // When the receipt is retried after the browser has closed
    await failing.stop();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await page.getByRole("button", { name: "2 unread threads on PR 1", exact: true }).waitFor();

    // Then the acknowledged reply has not been submitted again
    const github = await biff.fakes.pullRequests.read.query({ alias });
    // A published reply ends with Biff's hidden submission marker, so match its start.
    const replies = [...github.published.comments, ...github.published.inline];
    expect(replies.filter((reply) => reply.body.startsWith("My answer"))).toHaveLength(1);
  });

  test("replying selects the next inbox thread once GitHub accepts it", async ({ page, biff }) => {
    // Given two unread threads and a reply that GitHub holds
    await openMyPullRequest(biff, {
      files: { "file.ts": { before: "old\nold\n", after: "new\nnew\n" } },
    });
    await comment(biff, { body: "First question", path: "file.ts", line: 1 });
    await comment(biff, { body: "Next question", path: "file.ts", line: 2 });
    await syncInbox(biff);
    const hold = await biff.fakes.githubHolds.create.mutate({ method: "postComment" });
    await openInboxComments(page);
    await openThread(page, "First question");
    await page.getByRole("combobox", { name: "Thread reply", exact: true }).fill("My answer");

    // When the reply is submitted and GitHub accepts it
    await page.getByRole("button", { name: "Save as Comment", exact: true }).click();
    await biff.fakes.githubHolds.delete.mutate(hold);

    // Then the next thread is selected in the still-open browser
    await expect(
      page.locator(".file-comment-thread").filter({ hasText: "Next question" }),
    ).toBeFocused();
  });

  test("replying to the final thread keeps the comments browser open", async ({ page, biff }) => {
    // Given the final unread thread in the inbox browser
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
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

  test("a new PR comment returns to the existing comments list", async ({ page, biff }) => {
    // Given a new PR comment composed from the comments browser
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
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

  test("the unread badge shows the Unread filter on while the PR is still loading", async ({
    page,
    biff,
  }) => {
    // Given a PR whose metadata has not arrived yet
    await openMyPullRequest(biff);
    await createFeedback(biff);
    await syncInbox(biff);
    await holdRequests(page, "pr.overview");
    await page.goto("/prs");

    // When its unread badge is opened
    await page.getByRole("button", { name: "3 unread threads on PR 1", exact: true }).click();

    // Then the loading comment browser already filters to unread threads
    await expect(page.getByRole("checkbox", { name: /^Unread/ })).toBeChecked();
  });
});

const alias = "example/repo/1";
const pr = { repo: "example/repo", number: 1 };

/**
 * `file.ts` with changes on lines 1 and 25, which GitHub shows as two hunks.
 *
 * With three lines of context, the hunks cover lines 1–4 and 22–28, so line 18 is in neither.
 */
const twoHunks: FileChange = {
  before: lines("old first", "old target"),
  after: lines("new first", "new target"),
};

/** Open my PR 1, "My change", which changes the first line of `file.ts`. */
async function openMyPullRequest(
  biff: Biff,
  fields: Partial<PullRequestInput> = {},
): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "My change",
    author: "reviewer",
    body: "Description belongs in overview",
    files: { "file.ts": { before: "old\n", after: "new\n" } },
    ...fields,
  });
}

/** A comment on PR 1, written on GitHub by alice unless `author` says otherwise. */
function comment(biff: Biff, fields: Omit<CommentInput, "alias">) {
  return biff.fakes.comments.create.mutate({ alias, author: "alice", ...fields });
}

/**
 * Alice's three kinds of feedback on PR 1: a general comment, a review summary and a line comment.
 *
 * On my own PR, each is one unread conversation. Returns their GitHub IDs.
 */
async function createFeedback(
  biff: Biff,
): Promise<{ general: number; review: number; line: number }> {
  const general = await comment(biff, { body: "Please update the description" });
  const review = await biff.fakes.reviews.create.mutate({
    alias,
    author: "alice",
    state: "COMMENTED",
    body: "One more concern",
  });
  const line = await comment(biff, { body: "Check this constant", path: "file.ts", line: 1 });
  return { general: general.id, review: review.id, line: line.id };
}

/**
 * Alice's PR 1, which requests my review. On three lines, she answered my line comments.
 *
 * On someone else's PR, Biff counts only replies in threads where I commented. So each answer is
 * one unread thread.
 */
async function answerMyComments(biff: Biff): Promise<void> {
  await openMyPullRequest(biff, {
    author: "alice",
    reviewRequested: true,
    files: { "file.ts": { before: "a\nb\nc\n", after: "x\ny\nz\n" } },
  });
  for (const line of [1, 2, 3]) {
    const mine = await comment(biff, {
      author: "reviewer",
      body: `Question ${line}`,
      path: "file.ts",
      line,
    });
    await comment(biff, { body: `Answer ${line}`, inReplyTo: mine.id });
  }
}

/** Have Biff read both inbox tabs from GitHub, as its background poll does, and wait for both. */
async function syncInbox(biff: Biff): Promise<void> {
  for (const tab of ["authored", "requested"] as const) {
    await biff.api.inbox.refresh.mutate({ tab });
    await expect
      .poll(async () => (await biff.api.inbox.list.query({ tab })).refreshing)
      .toBe(false);
  }
}

/** PR 1's unread badge in the inbox, whatever its count. */
function unreadBadge(page: Page) {
  return page.getByRole("button", { name: /^\d+ unread threads on PR 1$/ });
}

/** Open the inbox's unread-only review browser without navigating away. */
async function openInboxComments(page: Page) {
  await page.goto("/prs");
  await unreadBadge(page).click();
  await page.locator(".file-comment-thread").first().waitFor();
}

/** Use the same preview entry point as mouse and keyboard users of file comments. */
async function openThread(page: Page, body: string) {
  await page.locator(".file-comment-thread").filter({ hasText: body }).click();
  await page.locator(".comment-detail").waitFor();
}

/** A 40-line file whose first line is `first` and 25th is `target`; the rest read `line 2` and so on. */
function lines(first: string, target: string): string {
  return Array.from({ length: 40 }, (_, index) =>
    index === 0 ? first : index === 24 ? target : `line ${index + 1}`,
  )
    .map((line) => `${line}\n`)
    .join("");
}
