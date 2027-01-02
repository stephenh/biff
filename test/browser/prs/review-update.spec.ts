import type { Page } from "@playwright/test";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { activity } from "../fixtures/activity";
import { failRequests, holdRequests, holdResponses } from "../support/requests";
import { expect, test, type Biff } from "../support/server";
import { syncPullRequest } from "../support/pullRequests";

test.describe("Review update notice", () => {
  test.use({ reducedMotion: "reduce" });

  test("a newer head shows an informational update beside the PR title", async ({ page, biff }) => {
    // Given a PR the reader opened just before a push arrived
    await createPullRequest(biff);
    await openBehind(page, biff, () => push(biff));

    // When the comparison mismatch is discovered
    await page.getByRole("status", { name: "PR update", exact: true }).waitFor();

    // Then the notice belongs to the title rather than the global error indicator
    await expect(
      page.locator(".pr-review-heading").getByRole("status", { name: "PR update", exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: "/tmp/opencode/biff-pr-update-desktop.png" });
  });

  test("a push to a PR without comments shows the notice in an open tab", async ({
    page,
    biff,
  }) => {
    // Given a reader with an open PR that has no comments
    await createPullRequest(biff);
    // Biff checks for pushes only after it records the PR's hunks, so wait for the first one.
    const seen = page.waitForResponse(
      (response) => procedureOf(response.url()) === "review.seeHunk",
    );
    await page.goto("/pr/example/repo/1");
    await seen;
    // When someone pushes two commits and Biff's next read of the PR finds them
    await push(biff);
    await push(biff);
    await biff.api.pr.conversation.query({ pr, refresh: true });
    // Then the open tab offers both new commits
    await expect(page.getByRole("button", { name: "2 new commits", exact: true })).toBeVisible();
  });

  test("opening a saved PR right after a push shows the notice", async ({ page, biff }) => {
    // Given a PR that Biff just synced
    await createPullRequest(biff);
    await syncPullRequest(biff, pr);
    // And a push that Biff hasn't heard of
    await push(biff);
    // When the reader opens the PR
    await page.goto("/pr/example/repo/1");
    // Then the page offers the new commit, without waiting for the next check that is due
    await expect(page.getByRole("button", { name: "1 new commit", exact: true })).toBeVisible();
  });

  test("a push that lands while the page checks for one still shows the notice", async ({
    page,
    biff,
  }) => {
    // Given a reader with an open PR
    await createPullRequest(biff);
    const seen = page.waitForResponse(
      (response) => procedureOf(response.url()) === "review.seeHunk",
    );
    await page.goto("/pr/example/repo/1");
    await seen;
    // And a check that read the PR before the push, and whose answer is still on its way
    const check = await holdResponses(page, "pr.pendingReview");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await check.answered;
    // When Biff syncs a push, and the reader returns to the tab before that answer arrives
    await push(biff);
    await syncPullRequest(biff, pr);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await check.release();
    // Then the tab checks again and offers the new commit
    await expect(page.getByRole("button", { name: "1 new commit", exact: true })).toBeVisible();
  });

  test("the stale comparison placeholder is removed from the reading surface", async ({
    page,
    biff,
  }) => {
    // Given a PR the reader opened just before a push arrived
    await createPullRequest(biff);
    await openBehind(page, biff, () => push(biff));

    // When the title has registered the update
    await page.getByRole("status", { name: "PR update", exact: true }).waitFor();

    // Then no standalone comparison-changed paragraph interrupts the review
    await expect(
      page.getByText(
        "This PR comparison changed. Your saved comments are kept; refresh before choosing a new anchor.",
        { exact: true },
      ),
    ).toHaveCount(0);
  });

  test("a base-only update also appears beside the title", async ({ page, biff }) => {
    // Given a PR the reader opened just before its base moved, with the head unchanged
    await createPullRequest(biff);
    await openBehind(page, biff, () =>
      biff.fakes.pullRequests.update.mutate({ alias: "example/repo/1", base: "d".repeat(40) }),
    );

    // When the review loads
    // Then the same update action is available
    await expect(page.getByRole("button", { name: "Update available", exact: true })).toBeVisible();
  });

  test("the title offers an actionable reload and clears after loading the latest comparison", async ({
    page,
    biff,
  }) => {
    // Given the update notice beside the PR title, for a push that also renamed the PR
    await createPullRequest(biff);
    await openBehind(page, biff, async () => {
      await biff.fakes.pullRequests.update.mutate({
        alias: "example/repo/1",
        title: "Updated review",
      });
      await push(biff);
    });

    // When the reader reloads from the title
    await page.getByRole("button", { name: "1 new commit", exact: true }).click();
    await page.locator(".pr-review-heading strong").filter({ hasText: "Updated review" }).waitFor();

    // Then the obsolete notice is gone
    await expect(page.getByRole("status", { name: "PR update", exact: true })).toHaveCount(0);
  });

  test("saved review comments survive the reload action", async ({ page, biff }) => {
    // Given a saved review comment
    await createPullRequest(biff);
    await savePendingReview(biff, {
      body: "Saved summary",
      comments: [{ path: "file.ts", side: "RIGHT", line: 1, body: "Saved review comment" }],
    });
    // And the reader opened the PR just before a push that also renamed it
    await openBehind(page, biff, async () => {
      await biff.fakes.pullRequests.update.mutate({
        alias: "example/repo/1",
        title: "Updated review",
      });
      await push(biff);
    });

    // When the reader reloads and reopens their review
    await page.getByRole("button", { name: "1 new commit", exact: true }).click();
    await page.locator(".pr-review-heading strong").filter({ hasText: "Updated review" }).waitFor();
    await page.locator(".pr-title-button").click();

    // Then the saved comment text remains available
    await expect(
      page.getByRole("combobox", { name: "Pending comment 1", exact: true }),
    ).toHaveValue("Saved review comment");
  });

  test("pending saves disable reload rather than discard the write", async ({ page, biff }) => {
    // Given a PR the reader opened just before a push arrived
    await createPullRequest(biff);
    await openBehind(page, biff, () => push(biff));
    // And a pending review save held in flight
    const held = await holdRequests(page, "pr.savePendingReview");
    await page.locator(".pr-title-button").click();
    await page
      .getByRole("combobox", { name: "Review summary", exact: true })
      .fill("New unsaved summary");
    await page.getByRole("button", { name: "Close PR overview", exact: true }).click();

    // When the reader returns to the title before the save finishes
    await page.getByRole("status", { name: "PR update", exact: true }).waitFor();

    // Then reload is unavailable while the write is pending
    await expect(page.getByRole("button", { name: "1 new commit", exact: true })).toBeDisabled();
    await held.waitForHeld(1);
    await held.release();
  });

  test("reload becomes available after the pending draft is acknowledged", async ({
    page,
    biff,
  }) => {
    // Given a PR the reader opened just before a push arrived
    await createPullRequest(biff);
    await openBehind(page, biff, () => push(biff));
    // And a held pending review save
    const held = await holdRequests(page, "pr.savePendingReview");
    await page.locator(".pr-title-button").click();
    await page
      .getByRole("combobox", { name: "Review summary", exact: true })
      .fill("New saved summary");
    await page.getByRole("button", { name: "Close PR overview", exact: true }).click();

    // When the server acknowledges the write
    await held.waitForHeld(1);
    await held.release();

    // Then the update action becomes available directly beside the title
    await expect(page.getByRole("button", { name: "1 new commit", exact: true })).toBeEnabled();
  });

  test("browser-only line-comment text also blocks reload", async ({ page, biff }) => {
    // Given a PR the reader opened just before a push arrived
    await createPullRequest(biff);
    await openBehind(page, biff, () => push(biff));
    // And a line comment that has not been admitted to the saved pending review
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("c");
    await page
      .getByRole("combobox", { name: "Inline comment", exact: true })
      .fill("Keep this unsaved line comment");
    await page.keyboard.press("Escape");

    // When the reader returns to the title's reload action
    await page.getByRole("status", { name: "PR update", exact: true }).waitFor();

    // Then reloading cannot silently discard that browser-only text
    await expect(page.getByRole("button", { name: "1 new commit", exact: true })).toBeDisabled();
  });

  test("an available update does not register as global activity needing attention", async ({
    page,
    biff,
  }) => {
    // Given a PR the reader opened just before a push arrived, with no failed operations
    await createPullRequest(biff);
    await openBehind(page, biff, () => push(biff));

    // When the title displays the update
    await page.getByRole("status", { name: "PR update", exact: true }).waitFor();

    // Then the cloud remains quiet instead of showing the notice's exclamation badge
    await expect(page.locator(".review-navigation > .activity-slot")).toHaveAttribute(
      "data-activity-state",
      "idle",
    );
  });

  test("actual save failures still appear in Activity", async ({ page, biff }) => {
    // Given a PR the reader opened just before a push arrived
    await createPullRequest(biff);
    await openBehind(page, biff, () => push(biff));
    // And a server that rejects draft saves
    await failRequests(page, "pr.savePendingReview", "Draft save unavailable");
    await page.locator(".pr-title-button").click();

    // When a draft save fails
    await page
      .getByRole("combobox", { name: "Review summary", exact: true })
      .fill("Keep this failed save visible");
    await page.getByRole("button", { name: "Close PR overview", exact: true }).click();

    // Then genuine errors remain distinct from the informational title notice
    await expect(activity(page, "Activity: 1 operation needs attention")).toBeVisible();
  });

  test("a long PR title keeps the update notice usable on a narrow screen", async ({
    page,
    biff,
  }) => {
    // Given a narrow screen and a title long enough to wrap
    await page.setViewportSize({ width: 540, height: 900 });
    await createPullRequest(
      biff,
      "Keep local review history available while the pull request changes",
    );

    // When the PR loads with a newer comparison available
    await openBehind(page, biff, () => push(biff));
    await page.getByRole("button", { name: "1 new commit", exact: true }).waitFor();

    // Then the title controls fit without horizontal overflow
    expect(
      await page
        .locator(".source-toolbar")
        .evaluate((toolbar) => toolbar.scrollWidth <= toolbar.clientWidth),
    ).toBe(true);
    await page.screenshot({ path: "/tmp/opencode/biff-pr-update-narrow.png" });
  });

  test("the update text is the only reload action in the notice", async ({ page, biff }) => {
    // Given a PR the reader opened just before a push arrived
    await createPullRequest(biff);
    await openBehind(page, biff, () => push(biff));

    // When the title displays its update notice
    const notice = page.getByRole("status", { name: "PR update", exact: true });

    // Then the notice has one action rather than separate update text and a Reload link
    await expect(notice.getByRole("button")).toHaveText("1 new commit");
  });

  test("a private question blocks switching comparisons until the reader finishes it", async ({
    page,
    biff,
  }) => {
    // Given an available update and an unsent private question on the old comparison
    await createPullRequest(biff);
    await openBehind(page, biff, () => push(biff));
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("c");
    await page.getByRole("button", { name: "Ask AI" }).click();
    await page.getByLabel("AI question").fill("Why change this?");
    // When the reader closes the private composer
    await page.keyboard.press("Escape");
    // Then the update cannot strand the question on the previous comparison
    await expect(page.getByRole("button", { name: "1 new commit" })).toBeDisabled();
  });

  test("clearing the last private question in another tab enables the update", async ({
    page,
    biff,
  }) => {
    // Given two tabs show the same comparison before the push
    await createPullRequest(biff);
    const other = await page.context().newPage();
    await openBehind(page, biff, async () => {
      await other.goto("/pr/example/repo/1");
      await other.locator("[data-biff-focused]").waitFor();
      await other.keyboard.press("c");
      await other.getByRole("button", { name: "Ask AI" }).click();
      // And the reader leaves a question in the second tab
      await other.getByLabel("AI question").fill("Why change this?");
      await push(biff);
    });
    await page.getByText(/Save or clear your line-comment drafts/).waitFor();
    // When the reader clears the question in that tab
    await other.getByLabel("AI question").clear();
    // Then the first tab can switch comparisons
    await expect(page.getByRole("button", { name: "1 new commit" })).toBeEnabled();
  });
});

const pr = { repo: "example/repo", number: 1 };

/** The reader's own PR, which changes one line of `file.ts`. */
async function createPullRequest(biff: Biff, title = "Original review"): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias: "example/repo/1",
    author: "reviewer",
    title,
    body: "PR description",
    files: { "file.ts": change("const value = 1;\n", "const value = 2;\n") },
  });
}

/** Push a new head that changes `file.ts` again. */
async function push(biff: Biff): Promise<void> {
  await biff.fakes.pushes.create.mutate({
    alias: "example/repo/1",
    files: { "file.ts": change("const value = 1;\n", "const value = 3;\n") },
  });
}

/** Save the reader's pending review at the PR's current head. */
async function savePendingReview(
  biff: Biff,
  draft: {
    body: string;
    comments: { path: string; side: "LEFT" | "RIGHT"; line: number; body: string }[];
  },
): Promise<void> {
  const github = await biff.fakes.pullRequests.read.query({ alias: "example/repo/1" });
  await biff.api.pr.savePendingReview.mutate({
    pr,
    commitId: github.activity.head,
    baseCommitId: github.base,
    version: 1,
    ...draft,
    comments: draft.comments.map((comment) => ({
      ...comment,
      id: crypto.randomUUID(),
      commitId: github.activity.head,
      baseCommitId: github.base,
    })),
  });
}

/**
 * Open the PR at its current comparison, while `update` lands on GitHub right behind it.
 *
 * The page's first draft read is held until the server has synced the updated comparison, so the
 * draft then reports a head or base newer than the one the page shows. This is what a reader sees
 * when a push lands while the review loads.
 *
 * It also waits for the viewer to save the focused hunk as seen. The notice does nothing while a
 * save is in flight, so a click that raced that save would be ignored.
 */
async function openBehind(page: Page, biff: Biff, update: () => Promise<unknown>): Promise<void> {
  const before = await biff.fakes.pullRequests.read.query({ alias: "example/repo/1" });
  const held = await holdRequests(page, "pr.pendingReview");
  // The page shows the comparison from its `pr.openDiff` answer, then reads the draft.
  const loaded = page.waitForResponse((response) => procedureOf(response.url()) === "pr.openDiff");
  const seen = page.waitForResponse((response) => procedureOf(response.url()) === "review.seeHunk");
  await page.goto("/pr/example/repo/1");
  await Promise.all([loaded, held.waitForHeld(1)]);
  await update();
  await syncPullRequest(biff, pr);
  // The sync also moved the thread attachments to GitHub's current comparison.
  await expect
    .poll(async () => {
      const draft = await biff.api.pr.pendingReview.query({ pr });
      return draft.currentHead !== before.activity.head || draft.currentBase !== before.base;
    })
    .toBe(true);
  await held.release();
  await seen;
}

/** The procedure in a request URL, such as `pr.openDiff`. */
function procedureOf(url: string): string {
  return new URL(url).pathname.replace("/api/trpc/", "");
}

/** A file's text before and after the change. */
function change(before: string, after: string): FileChange {
  return { before, after };
}
