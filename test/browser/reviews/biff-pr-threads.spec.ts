import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type { FakePullRequest } from "../../fakes/FakeGitHub";
import { filesFromPatch } from "../../fakes/FakeWorkingCopyProvider";
import { failRequests, holdRequests, holdResponses } from "../support/requests";
import { expect, test, type Biff } from "../support/server";
import { syncPullRequest } from "../support/pullRequests";

test.describe("Biff threads on a PR", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("publishing a Biff thread replaces its unpublished label with a GitHub receipt", async ({
    page,
    biff,
  }) => {
    // Given a PR with an unpublished local note
    await createPullRequest(biff);
    await startThread(biff);
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();
    await expect(
      page
        .getByRole("region", { name: "Local comment thread" })
        .getByText("Local", { exact: true }),
    ).toBeVisible();

    // When the user explicitly publishes the saved thread
    await page.getByRole("button", { name: "Publish to PR", exact: true }).click();
    const link = page.getByRole("dialog").getByRole("link", { name: "GitHub", exact: true });
    await link.first().waitFor();

    // Then the publication status links to the actual GitHub comment
    const github = await biff.fakes.pullRequests.read.query({ alias });
    await expect(link.first()).toHaveAttribute("href", github.published.inline[0]!.html_url);
  });

  test("a local reply to a published thread is explicitly labeled unpublished", async ({
    page,
    biff,
  }) => {
    // Given a Biff thread whose root has been published
    await createPullRequest(biff);
    await startThread(biff);
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();
    await page.getByRole("button", { name: "Publish to PR", exact: true }).click();
    await expect(
      page.getByRole("dialog").getByRole("link", { name: "GitHub", exact: true }).first(),
    ).toBeVisible();

    // When another reply is saved only in Biff
    await page
      .getByRole("textbox", { name: "Thread reply", exact: true })
      .fill("This reply is still local.");
    await page.getByRole("button", { name: "Reply in Biff", exact: true }).click();
    await expect(page.locator(".comment-detail")).toHaveCount(0);
    await page.locator(".file-comment-thread").click();

    // Then that reply has its own unpublished badge despite the published root
    await expect(
      page
        .getByRole("region", { name: "Local comment thread" })
        .locator("article")
        .filter({ hasText: "This reply is still local." })
        .getByText("Local", { exact: true }),
    ).toBeVisible();
  });

  test("retrying a private question after a lost response saves it once", async ({
    page,
    biff,
  }) => {
    // Given the server saves the question but the browser loses the response
    await createPullRequest(biff);
    const lost = await holdResponses(page, "insights.ask");
    await page.goto("/pr/example/project/12");
    await page.locator('[data-content] > [data-line-index="3,2"]').click();
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment", { exact: true }).fill("Save this once.");
    await page.getByRole("button", { name: "Ask AI", exact: true }).click();
    await lost.answered;
    await lost.lose("Response lost");
    await activityFailure(page, "Response lost");

    // When the reader retries from Activity
    await retryInActivity(page);
    await expect(page.getByLabel("Inline comment", { exact: true })).toBeHidden();

    // Then the discussion contains one copy of the question
    const discussion = await biff.api.review.discussion.query({ review: pr });
    expect(
      discussion.threads.flatMap((thread) =>
        thread.messages.filter((message) => message.body === "Save this once."),
      ).length,
    ).toEqual(1);
  });

  test("Biff saves a reply once when browser storage recovers before a retry", async ({
    page,
    biff,
  }) => {
    // Given the browser saves the reply text but fails to save its first submission ID
    await createPullRequest(biff);
    await startThread(biff);
    await page.goto("/pr/example/project/12");
    const preview = page.locator('[data-biff-comment-preview][data-thread-type="local"]');
    const reply = page.getByRole("button", { name: "Reply in Biff" });
    await preview.click();
    await page.getByLabel("Thread reply", { exact: true }).fill("Check the tests.");
    await page.evaluate(() => {
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (!key.endsWith(":submission")) return save.call(this, key, value);
        Storage.prototype.setItem = save;
        throw new DOMException("Storage full", "QuotaExceededError");
      };
    });
    // And Biff saves the reply but the response gets lost
    const lost = await holdResponses(page, "review.replyToThread");
    await reply.click();
    await lost.answered;
    await lost.lose("Response lost");
    await activityFailure(page, "Response lost");
    // And storage recovers before Activity retries, but the second response gets lost too
    const retry = await holdResponses(page, "review.replyToThread");
    await retryInActivity(page);
    await retry.answered;
    await retry.lose("Retry response lost");
    await activityFailure(page, "Retry response lost");
    // When the reader reloads and sends the restored draft again
    await page.reload();
    await preview.click();
    await reply.click();
    await page.getByLabel("Thread reply", { exact: true }).waitFor({ state: "hidden" });
    // Then the thread has one copy of the reply
    const discussion = await biff.api.review.discussion.query({ review: pr });
    expect(discussion.threads[0]!.messages.slice(1).map((message) => message.body)).toEqual([
      "Check the tests.",
    ]);
  });

  test("retrying a local reply after another tab sends different text saves each reply once", async ({
    page,
    biff,
  }) => {
    // Given one tab has a reply ready
    await createPullRequest(biff);
    await startThread(biff);
    await page.goto("/pr/example/project/12");
    await page.locator('[data-biff-comment-preview][data-thread-type="local"]').click();
    await page.getByLabel("Thread reply", { exact: true }).fill("Check the tests.");
    // And the other tab loses the response after Biff saves a different reply
    const other = await page.context().newPage();
    const lost = await holdResponses(other, "review.replyToThread");
    await other.goto(page.url());
    await other.locator('[data-biff-comment-preview][data-thread-type="local"]').click();
    await other.getByLabel("Thread reply", { exact: true }).fill("Check the docs.");
    await other.getByRole("button", { name: "Reply in Biff" }).click();
    await lost.answered;
    await lost.lose("Response lost");
    await activityFailure(other, "Response lost");
    // When the first tab sends its reply and the other retries after a reload
    await page.getByRole("button", { name: "Reply in Biff" }).click();
    await page.getByLabel("Thread reply", { exact: true }).waitFor({ state: "hidden" });
    await other.reload();
    await other.locator('[data-biff-comment-preview][data-thread-type="local"]').click();
    await other.getByRole("button", { name: "Reply in Biff" }).click();
    await other.getByLabel("Thread reply", { exact: true }).waitFor({ state: "hidden" });
    // Then Biff has one copy of each reply
    const discussion = await biff.api.review.discussion.query({ review: pr });
    expect(discussion.threads[0]!.messages.slice(1).map((message) => message.body)).toEqual([
      "Check the docs.",
      "Check the tests.",
    ]);
  });

  test("retrying a private draft from an earlier release reopens its original conversation", async ({
    page,
    biff,
  }) => {
    // Given Biff saved the question but the browser kept its text and submission ID
    await createPullRequest(biff);
    await askAboutPageSize(biff);
    const original = await biff.api.review.discussion.query({ review: pr });
    const message = original.threads[0]!.messages[0]!;
    await page.addInitScript(
      (draft) => {
        localStorage.setItem(draft.key, draft.body);
        localStorage.setItem(
          `${draft.key}:submission`,
          JSON.stringify({ body: draft.body, id: draft.id }),
        );
      },
      {
        key: `biff-local-comment:${alias}:${base}:${head}:{"path":"src/reviews.ts","line":3,"side":"RIGHT"}:ai`,
        body: message.body,
        id: message.id,
      },
    );
    // When the reader reopens the line and sends the restored private draft
    await page.goto("/pr/example/project/12");
    await page.locator('[data-biff-comment-preview][data-thread-type="ai"]').waitFor();
    await page
      .locator('[data-content] > [data-line-index="3,2"]')
      .click({ position: { x: 10, y: 5 } });
    await page.keyboard.press("c");
    await page.getByRole("button", { name: "Ask AI" }).click();
    await page.getByLabel("AI question").waitFor();
    await page.getByRole("button", { name: "Ask AI" }).click();
    await page.getByText("Claude's answer", { exact: true }).waitFor();
    // Then the original conversation is still the only one
    expect((await biff.api.review.discussion.query({ review: pr })).threads).toHaveLength(1);
  });

  test("a local message can't be edited while its thread is publishing", async ({ page, biff }) => {
    // Given a PR with an unpublished local note
    await createPullRequest(biff);
    await startThread(biff);
    // And GitHub holds the publication
    const hold = await biff.fakes.githubHolds.create.mutate({ method: "postInlineComment" });
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();

    // When the reader publishes the thread
    await page.getByRole("button", { name: "Publish to PR", exact: true }).click();

    // Then its message can't be edited until the publication finishes
    await expect(
      page.getByRole("dialog").getByRole("button", { name: "Edit", exact: true }),
    ).toBeDisabled();
    await biff.fakes.githubHolds.delete.mutate(hold);
  });

  test("a published Biff thread is listed once after a reload", async ({ page, biff }) => {
    // Given a PR with an unpublished local note
    await createPullRequest(biff);
    await startThread(biff);
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").click();
    // And the reader publishes it
    await page.getByRole("button", { name: "Publish to PR", exact: true }).click();
    await expect(
      page.getByRole("dialog").getByRole("link", { name: "GitHub", exact: true }).first(),
    ).toBeVisible();

    // When the reader reloads and opens Review comments again
    await page.reload();
    await page.getByRole("button", { name: "Review comments", exact: true }).click();

    // Then the list shows the one Biff thread, not a second GitHub copy
    await expect(page.getByText("1 thread · 1 unresolved", { exact: true })).toBeVisible();
  });

  test("another reviewer's avatar tooltip shows their GitHub login", async ({ page, biff }) => {
    // Given a published Biff thread that alice answered on GitHub
    await createPullRequest(biff);
    await aliceReplies(biff, await startThread(biff));

    // When the reader opens the thread from Review comments
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").click();

    // Then Alice's avatar identifies her by login
    await expect(
      page
        .getByRole("dialog")
        .locator("article")
        .filter({ hasText: "Zero is fine here." })
        .getByRole("img", { name: "alice", exact: true }),
    ).toHaveAttribute("title", "alice");
  });

  test("the reader can mark another person's GitHub reply read", async ({ page, biff }) => {
    // Given a published Biff thread that alice answered on GitHub
    await createPullRequest(biff);
    const reply = await aliceReplies(biff, await startThread(biff));
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").click();

    // When the reader marks alice's reply read
    await page.getByRole("button", { name: "Mark comment read", exact: true }).click();

    // Then the inbox's receipts hold her reply's GitHub key
    await expect
      .poll(async () => (await biff.api.review.discussion.query({ review: pr })).commentReads)
      .toEqual([`github:${reply}`]);
  });

  test("the reader can copy an AI answer into an editable pending comment", async ({
    page,
    biff,
  }) => {
    // Given a question on a changed line
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator('[data-content] > [data-line-index="3,2"]').click();
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment", { exact: true }).fill("Why does this matter?");
    await page.getByRole("button", { name: "Ask AI", exact: true }).click();
    // When the reader edits the answer before saving a draft
    await page.getByRole("button", { name: "Draft review comment" }).click();
    const draft = page.getByRole("textbox", { name: "Review comment draft" });
    await expect(draft).toHaveValue("Claude's answer");
    await draft.fill("Could you explain this?");
    await page.getByRole("button", { name: "Add to Review" }).click();
    // Then only the edited text joins the pending review
    await expect
      .poll(async () =>
        (await biff.api.pr.pendingReview.query({ pr })).comments.map((comment) => comment.body),
      )
      .toEqual(["Could you explain this?"]);
  });

  test("Review comments hides Publish to PR for private AI threads", async ({ page, biff }) => {
    // Given a question and answer on a PR
    await createPullRequest(biff);
    await askAboutPageSize(biff);
    await page.goto("/pr/example/project/12");
    // When the reader opens the saved thread in Review comments
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();
    await page.locator(".comment-header").getByText("AI", { exact: true }).waitFor();
    // Then there is no whole-thread publication action
    await expect(page.getByRole("button", { name: "Publish to PR" })).toHaveCount(0);
  });

  test("asking after closing a local thread starts a separate conversation", async ({
    page,
    biff,
  }) => {
    // Given a reader who just closed an embedded local thread
    await createPullRequest(biff);
    await startThread(biff);
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();
    await page.getByRole("button", { name: "Close review comments", exact: true }).click();
    // When the reader asks about another line
    await page.locator('[data-content] > [data-line="8"]').last().click();
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment", { exact: true }).fill("Why filter drafts?");
    await page.getByRole("button", { name: "Ask AI", exact: true }).click();
    // Then the answer appears in its own dialog
    await expect(
      page.getByRole("dialog", { name: "AI conversation" }).getByText("Claude's answer"),
    ).toBeVisible();
  });

  test("an Ask AI response preserves text entered while the request was in flight", async ({
    page,
    biff,
  }) => {
    // Given a question that Biff saved before the response reached the browser
    await createPullRequest(biff);
    const held = await holdResponses(page, "insights.ask");
    await page.goto("/pr/example/project/12");
    await page.locator('[data-content] > [data-line-index="3,2"]').click();
    await page.keyboard.press("c");
    const input = page.getByLabel("Inline comment", { exact: true });
    await input.fill("Why?");
    await page.getByRole("button", { name: "Ask AI", exact: true }).click();
    await held.answered;
    // When the reader starts another draft before the response arrives
    await input.fill("A new question");
    await held.release();
    await page.locator("dialog button.ask-ai:enabled").waitFor();
    // Then the reader can keep typing in that draft
    await expect(input).toHaveValue("A new question");
  });

  test("private Markdown never loads a remote image", async ({ page, biff }) => {
    // Given an image in a private message
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator('[data-content] > [data-line-index="3,2"]').click();
    await page.keyboard.press("c");
    await page
      .getByLabel("Inline comment", { exact: true })
      .fill("What is ![this](https://example.invalid/x)?");
    // When Biff renders the conversation
    await page.getByRole("button", { name: "Ask AI", exact: true }).click();
    await page.getByText("Claude's answer", { exact: true }).waitFor();
    // Then the browser has no image to fetch
    await expect(page.locator('img[src="https://example.invalid/x"]')).toHaveCount(0);
  });

  test("a reader can draft a review comment from part of an answer", async ({ page, biff }) => {
    // Given a reader who opened the private composer before typing
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator('[data-content] > [data-line-index="3,2"]').click();
    await page.keyboard.press("c");
    await page.getByRole("button", { name: "Ask AI", exact: true }).click();
    await page.getByLabel("AI question").fill("Why?");
    await page.getByRole("button", { name: "Ask AI", exact: true }).click();
    // When they select just the word "answer" and open a draft
    await page.getByText("Claude's answer", { exact: true }).evaluate((element) => {
      const node = element.firstChild!;
      window.getSelection()!.setBaseAndExtent(node, 9, node, 15);
    });
    await page.getByRole("button", { name: "Draft review comment" }).click();
    // Then only the selection is copied into the editor
    await expect(page.getByLabel("Review comment draft")).toHaveValue("answer");
  });

  test("a draft from an AI thread follows its line to the new PR head", async ({ page, biff }) => {
    // Given an AI answer on line 3
    await createPullRequest(biff);
    await askAboutPageSize(biff);
    // And the author moves the page size to line 4
    const latest = await movePageSize(biff);
    // When the reader adds the answer to the pending review
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();
    await page.getByRole("button", { name: "Draft review comment" }).click();
    await page.getByRole("button", { name: "Add to Review" }).click();
    // Then the draft targets the moved line in the new comparison
    await expect
      .poll(async () => (await biff.api.pr.pendingReview.query({ pr })).comments)
      .toMatchObject([{ line: 4, commitId: latest.activity.head, needsReanchoring: false }]);
  });

  test("a draft from an AI thread asks for the latest diff after a push", async ({
    page,
    biff,
  }) => {
    // Given a reader with an AI answer open on line 3
    await createPullRequest(biff);
    await askAboutPageSize(biff);
    await page.goto("/pr/example/project/12");
    await page.locator('[data-biff-comment-preview][data-thread-type="ai"]').click();
    // And a push that moves the page size to line 4
    await movePageSize(biff);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByRole("status", { name: "PR update", exact: true }).waitFor();
    // When the reader drafts a review comment from the answer
    await page.getByRole("button", { name: "Draft review comment" }).click();
    // Then Biff won't add it to a line that the open diff doesn't show
    await expect(
      page.getByText("The PR changed. Review the latest diff before adding a draft."),
    ).toBeVisible();
  });

  test("Biff explains that Claude uses the latest PR when the original lines no longer match", async ({
    page,
    biff,
  }) => {
    // Given a question about the page size
    await createPullRequest(biff);
    await askAboutPageSize(biff);
    // And the latest diff has no matching line
    await biff.fakes.pushes.create.mutate({
      alias,
      files: {
        "src/reviews.ts": {
          before: "\n\nconst PAGE_SIZE = 20;\n",
          after: "\n\nconst PAGE_SIZE = 100;\n",
        },
      },
    });
    // When the reader reopens the question from Review comments
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();
    // Then the reader knows the next turn will still review the latest code
    await expect(page.getByText(/Claude will use the latest PR/)).toBeVisible();
  });

  test("Biff offers no draft when two lines match the original selection", async ({
    page,
    biff,
  }) => {
    // Given a question about the page size
    await createPullRequest(biff);
    await askAboutPageSize(biff);
    // And a push duplicates the selected line
    await biff.fakes.pushes.create.mutate({
      alias,
      files: {
        "src/reviews.ts": {
          before: "\n\nconst PAGE_SIZE = 20;\n",
          after:
            "function first() {\nconst PAGE_SIZE = 50;\n}\nfunction second() {\nconst PAGE_SIZE = 50;\n}\n",
        },
      },
    });
    // When the reader opens the answer
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();
    await page
      .getByRole("region", { name: "AI conversation" })
      .getByText("Claude's answer", { exact: true })
      .waitFor();
    // Then the reader cannot accidentally draft a comment on either line
    await expect(page.getByRole("button", { name: "Draft review comment" })).toHaveCount(0);
  });

  test("GitHub, draft, local and AI comments have distinct gutter markers", async ({
    page,
    biff,
  }) => {
    // Given four kinds of thread on the same file
    await createPullRequest(biff);
    await biff.fakes.comments.create.mutate({
      alias,
      author: "alice",
      path: "src/reviews.ts",
      line: 8,
      body: "Can we keep the draft check here?",
    });
    // And a local note on line 3
    await startThread(biff);
    // And a private question about the sort order
    await biff.api.insights.ask.mutate({
      pr,
      commitId: head,
      baseCommitId: base,
      path: "src/reviews.ts",
      line: 9,
      side: "RIGHT",
      body: "Why does the newest review come first?",
      submissionId: crypto.randomUUID(),
    });
    // And a pending review comment
    await biff.api.pr.savePendingReview.mutate({
      pr,
      commitId: head,
      version: 1,
      body: "",
      comments: [
        {
          id: crypto.randomUUID(),
          path: "src/reviews.ts",
          line: 14,
          side: "RIGHT",
          body: "Could we include the review number too?",
        },
      ],
    });
    // When the reader opens the diff
    await page.goto("/pr/example/project/12");
    // Then the gutter identifies each thread in source order
    await expect
      .poll(() =>
        page
          .locator("[data-biff-comments]")
          .evaluateAll((buttons) =>
            buttons.map((button) => button.getAttribute("data-thread-type")),
          ),
      )
      .toEqual(["local", "github", "ai", "draft"]);
  });

  test("a private preview on a shared line opens its own conversation", async ({ page, biff }) => {
    // Given a local note and an AI question on line 3
    await createPullRequest(biff);
    await startThread(biff);
    await askAboutPageSize(biff);
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "2 threads on line 3", exact: true }).waitFor();
    // When the reader clicks the AI preview
    await page.locator('[data-biff-comment-preview][data-thread-type="ai"]').click();
    // Then the private answer opens directly
    await expect(
      page.getByRole("dialog", { name: "AI conversation" }).getByText("Claude's answer"),
    ).toBeVisible();
  });

  test("a published Biff thread identifies its unpublished reply in the preview", async ({
    page,
    biff,
  }) => {
    // Given a published Biff note
    await createPullRequest(biff);
    const threadId = await startThread(biff);
    await biff.api.review.publishThread.mutate({ review: pr, threadId });
    // And a reply still in Biff
    await biff.api.review.replyToThread.mutate({
      review: pr,
      threadId,
      body: "Keep this local.",
      submissionId: crypto.randomUUID(),
    });
    // When the reader opens the PR
    await page.goto("/pr/example/project/12");
    // Then the GitHub preview makes the unsent reply explicit
    await expect(
      page.locator('[data-biff-comment-preview][data-thread-type="github"]'),
    ).toHaveAccessibleName(/Local reply/);
  });

  test("the AI thread identifies the reader and Claude through avatar tooltips", async ({
    page,
    biff,
  }) => {
    // Given a private question and answer
    await createPullRequest(biff);
    await askAboutPageSize(biff);
    await page.goto("/pr/example/project/12");
    // When the reader opens the conversation from the diff
    await page.locator('[data-biff-comment-preview][data-thread-type="ai"]').click();
    // Then the reader's login supplies the initial and each tooltip names the speaker
    await expect(
      page.locator('.comment-overlay [title="You"], .comment-overlay [title="Claude"]'),
    ).toHaveText(["R", "C"]);
  });

  test("the Moved button appears before the Activity button in an AI thread", async ({
    page,
    biff,
  }) => {
    // Given an answer about the page size
    await createPullRequest(biff);
    await askAboutPageSize(biff);
    // And a push that moves the declaration to line 4
    await movePageSize(biff);
    // When the reader opens the moved thread
    await page.goto("/pr/example/project/12");
    await page.locator('[data-biff-comment-preview][data-thread-type="ai"]').click();
    // Then the short label keeps the full explanation in its tooltip
    await expect(
      page.locator(".comment-header [title]:has(+ .activity-slot)").filter({ hasText: "Moved" }),
    ).toHaveAttribute(
      "title",
      "This thread moved with the code. Earlier answers may refer to an older revision.",
    );
  });

  test("an open AI thread keeps its Moved button after another push", async ({ page, biff }) => {
    // Given a reader with an AI thread open after a push moved it to line 4
    await createPullRequest(biff);
    await askAboutPageSize(biff);
    await movePageSize(biff);
    await page.goto("/pr/example/project/12");
    await page.locator('[data-biff-comment-preview][data-thread-type="ai"]').click();
    // When another push arrives
    await biff.fakes.pushes.create.mutate({ alias, files: filesFromPatch(demoPatch) });
    await syncPullRequest(biff, pr);
    await page.getByRole("status", { name: "PR update", exact: true }).waitFor();
    // Then the thread still says that it moved to the line on screen
    await expect(page.getByRole("button", { name: "Moved", exact: true })).toBeVisible();
  });

  test("the reader can open the Moved explanation from Review comments with the keyboard", async ({
    page,
    biff,
  }) => {
    // Given a question whose line moved after a push
    await createPullRequest(biff);
    await askAboutPageSize(biff);
    await movePageSize(biff);
    // When the reader opens the conversation and activates Moved
    await page.goto("/pr/example/project/12");
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").click();
    await page.getByRole("button", { name: "Moved", exact: true }).press("Enter");
    // Then the reader can see the warning without hovering
    await expect(
      page.getByText(
        "This thread moved with the code. Earlier answers may refer to an older revision.",
      ),
    ).toBeVisible();
  });
  test("the AI badge aligns with the shared Comment title", async ({ page, biff }) => {
    // Given a private conversation
    await createPullRequest(biff);
    await askAboutPageSize(biff);
    // When the reader opens it from the diff
    await page.goto("/pr/example/project/12");
    await page.locator('[data-biff-comment-preview][data-thread-type="ai"]').click();
    const header = page.locator(".comment-header");
    const title = await header.getByText("Comment", { exact: true }).boundingBox();
    const badge = await header.getByText("AI", { exact: true }).boundingBox();
    // Then the badge and title share a vertical center
    expect(badge!.y + badge!.height / 2).toBeCloseTo(title!.y + title!.height / 2, 0);
  });

  test("a local thread uses the same marker in its header as in the diff", async ({
    page,
    biff,
  }) => {
    // Given a saved local note
    await createPullRequest(biff);
    await startThread(biff);
    // When the reader opens it from the diff
    await page.goto("/pr/example/project/12");
    await page.locator('[data-biff-comment-preview][data-thread-type="local"]').click();
    // Then the header identifies it as local
    await expect(page.locator('.comment-header [data-thread-type="local"]')).toHaveText("Local");
  });

  test("desktop can retry a mobile question without starting a second conversation", async ({
    page,
    biff,
  }) => {
    // Given Biff saved the question but the browser lost the response
    await createPullRequest(biff);
    const lost = await holdResponses(page, "insights.ask");
    await page.goto("/mobile/pr/example/project/12");
    const line = page.locator('[data-content] > [data-line-index="3,2"]');
    await line.click();
    await page.getByLabel("Inline comment").fill("Why this size?");
    await page.getByRole("button", { name: "Ask AI" }).click();
    await lost.answered;
    await lost.lose("Response lost");
    await activityFailure(page, "Response lost");
    // When the reader opens the desktop diff, the new AI thread already occupies the line
    await page.goto("/pr/example/project/12");
    await page.locator('[data-biff-comment-preview][data-thread-type="ai"]').waitFor();
    await line.click({ position: { x: 10, y: 5 } });
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment").waitFor();
    await page.getByRole("button", { name: "Ask AI" }).click();
    await page.getByLabel("AI question").waitFor();
    // Then Biff shows the original conversation
    expect((await biff.api.review.discussion.query({ review: pr })).threads).toHaveLength(1);
  });

  test("Ask AI keeps the conversation directly below the selected line after scrolling", async ({
    page,
    biff,
  }) => {
    // Given a wrapped paragraph that the viewer scrolls up to make room for the composer
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.setViewportSize({ width: 1440, height: 940 });
    const before = Array.from({ length: 140 }, (_, index) => `Paragraph ${index + 1}.\n`);
    const after = before.slice();
    after[85] = `${"Describe the working copy here. ".repeat(7)}\n`;
    await biff.fakes.pullRequests.create.mutate({
      alias,
      title: "Review the README",
      files: { "README.md": { before: before.join(""), after: after.join("") } },
    });
    await page.goto("/pr/example/project/12/f/README.md#R86");
    const line = page.locator('[data-content] [data-line="86"][data-line-type="change-addition"]');
    await line.click();
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment").fill("Why this example?");
    // When the new conversation adds its first preview below the code
    await page.getByRole("button", { name: "Ask AI" }).click();
    const dialog = page.getByRole("dialog", { name: "AI conversation" });
    await dialog.getByText("Claude's answer").waitFor();
    // The diff viewer can replace the line between Playwright finding the preview and measuring it.
    // The measurement is then null, so measure the new preview.
    let preview: { y: number } | null = null;
    await expect
      .poll(async () => (preview = await line.locator("[data-biff-comment-preview]").boundingBox()))
      .not.toBeNull();
    // Then the dialog sits 8px below the text, where the preview starts
    expect((await dialog.boundingBox())!.y - preview!.y).toBeCloseTo(8, 0);
  });

  test("a follow-up drafted after the first AI answer survives reopening", async ({
    page,
    biff,
  }) => {
    // Given the reader opens the private composer before writing the first question
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator('[data-content] > [data-line-index="3,2"]').click();
    await page.keyboard.press("c");
    await page.getByRole("button", { name: "Ask AI" }).click();
    await page.getByLabel("AI question").fill("Why this limit?");
    await page.getByRole("button", { name: "Ask AI" }).click();
    await page.getByText("Claude's answer", { exact: true }).waitFor();
    // And the reader leaves a follow-up unsent
    await page.getByLabel("AI question").fill("What about the next page?");
    await page.keyboard.press("Escape");
    // When the reader reopens the same conversation
    await page.locator('[data-biff-comment-preview][data-thread-type="ai"]').click();
    // Then the reply box still holds the follow-up
    await expect(page.getByLabel("AI question")).toHaveValue("What about the next page?");
  });

  test("a saved AI conversation offers Reply for follow-ups", async ({ page, biff }) => {
    // Given an existing private conversation about the page size
    await createPullRequest(biff);
    await askAboutPageSize(biff);
    // When the reader opens the conversation from the diff
    await page.goto("/pr/example/project/12");
    await page.locator('[data-biff-comment-preview][data-thread-type="ai"]').click();
    // Then the action addresses the existing conversation
    await expect(page.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
  });

  test("an AI draft can retry loading the pending review from the diff", async ({ page, biff }) => {
    // Given the diff cannot load its pending review
    await createPullRequest(biff);
    await askAboutPageSize(biff);
    const failed = await failRequests(page, "pr.pendingReview", "Pending review unavailable");
    await page.goto("/pr/example/project/12");
    await activityFailure(page, "Pending review unavailable");
    // And the reader starts a draft from the answer
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();
    await page.getByRole("button", { name: "Draft review comment" }).click();
    const retry = page.getByRole("alert").getByRole("button", { name: "Retry" });
    await retry.click({ trial: true });
    // When the reader retries inside the draft editor
    // Hold background refreshes too, so they cannot remove Retry before the click.
    const loading = await holdRequests(page, "pr.pendingReview");
    await failed.stop();
    await retry.click();
    await loading.waitForHeld(1);
    await loading.release();
    // Then the reader can add the draft to the review
    await expect(page.getByRole("button", { name: "Add to Review" })).toBeEnabled();
  });
});

const alias = "example/project/12";
const pr = { repo: "example/project", number: 12 };

/** PR 12's head and base. A new thread's anchor names both. */
const head = "a".repeat(40);
const base = "b".repeat(40);

/** `demo.diff`, whose files are `src/reviews.ts`, `src/schema/review.graphql` and `src/settings.json`. */
const demoPatch = readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8");

/** Push a comment above the page size, which moves the declaration from line 3 to 4, and sync it. */
async function movePageSize(biff: Biff): Promise<FakePullRequest> {
  const pushed = await biff.fakes.pushes.create.mutate({
    alias,
    files: {
      "src/reviews.ts": {
        before: "\n\nconst PAGE_SIZE = 20;\n",
        after: "\n\n// Larger pages\nconst PAGE_SIZE = 50;\n",
      },
    },
  });
  await syncPullRequest(biff, pr);
  return pushed;
}

/** Ask about the page size on line 3 of the original diff. */
async function askAboutPageSize(biff: Biff): Promise<void> {
  await biff.api.pr.openDiff.query({ pr });
  await biff.api.insights.ask.mutate({
    pr,
    commitId: head,
    baseCommitId: base,
    side: "RIGHT",
    line: 3,
    path: "src/reviews.ts",
    body: "Why?",
    submissionId: crypto.randomUUID(),
  });
}

/** Open my PR 12, "Improve the viewer", whose one commit is `demo.diff`. */
async function createPullRequest(biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "Improve the viewer",
    author: "reviewer",
    head,
    base,
    files: filesFromPatch(demoPatch),
    patch: demoPatch,
  });
}

/**
 * Start the reader's Biff thread, "A private review note.", on line 3 of `src/reviews.ts`.
 *
 * Biff syncs the PR first, so its diff is saved and classified.
 */
async function startThread(biff: Biff): Promise<string> {
  await syncPullRequest(biff, pr);
  const discussion = await biff.api.review.createThread.mutate({
    review: pr,
    path: "src/reviews.ts",
    line: 3,
    side: "RIGHT",
    commitId: head,
    baseCommitId: base,
    body: "A private review note.",
    submissionId: crypto.randomUUID(),
  });
  return discussion.threads[0]!.id;
}

/**
 * Publish the Biff thread, then have alice reply to it on GitHub, and wait until Biff imports it.
 *
 * Publishing gives the root its GitHub ID, which alice's reply names as `inReplyTo`. Returns the
 * reply's GitHub ID.
 */
async function aliceReplies(biff: Biff, threadId: string): Promise<number> {
  const published = await biff.api.review.publishThread.mutate({ review: pr, threadId });
  const root = published.threads[0]!.messages[0]!.published!.id;
  const reply = await biff.fakes.comments.create.mutate({
    alias,
    author: "alice",
    body: "Zero is fine here.",
    inReplyTo: root,
  });
  await biff.api.pr.conversation.query({ pr, refresh: true });
  await expect
    .poll(
      async () =>
        (await biff.api.review.discussion.query({ review: pr })).threads[0]!.messages.length,
    )
    .toBe(2);
  return reply.id;
}

/** Background failures report in Activity, which keeps its entries in the DOM while the panel is closed. */
function activityFailure(page: Page, text: string) {
  return page
    .locator(".activity-panel .activity-failure")
    .filter({ hasText: text })
    .first()
    .waitFor({ state: "attached" });
}

/** Retry the failed operation from Activity, where background failures offer their Retry action. */
async function retryInActivity(page: Page) {
  await page
    .getByRole("button", { name: /Activity: .*attention/ })
    .first()
    .click();
  await page
    .getByRole("dialog", { name: "Activity" })
    .getByRole("button", { name: "Retry", exact: true })
    .click();
}
