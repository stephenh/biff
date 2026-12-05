import { activity } from "../fixtures/activity";
import { expect, test, type Biff } from "../support/server";

test.describe("Cached PR reads", () => {
  test.use({ reducedMotion: "reduce" });

  test("cached comments stay visible when background revalidation fails", async ({
    page,
    biff,
  }) => {
    // Given the reader's own PR, with saved feedback
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      author: "reviewer",
      files: {},
    });
    await biff.fakes.comments.create.mutate({
      alias: "example/repo/1",
      author: "teammate",
      body: "Previously saved feedback",
    });
    await refreshConversation(biff);
    // And a later refresh failed because GitHub was offline
    await biff.fakes.githubFailures.create.mutate({
      method: "conversation",
      message: "GitHub offline",
    });
    await refreshConversation(biff);

    // When the reader opens the conversation and inspects the failed-refresh status
    await page.goto("/pr/example/repo/1?comments=unread");
    await page.getByText("Previously saved feedback", { exact: true }).waitFor();
    await activity(page, "Activity: 1 operation needs attention").click();

    // Then the activity feedback explains the failure without removing cached text
    await expect(
      page.getByText(/GitHub refresh failed: GitHub offline/).filter({ visible: true }),
    ).toBeVisible();
  });

  test("cold preparation is not rendered as an empty conversation", async ({ page, biff }) => {
    // Given the reader's own PR, whose conversation GitHub hasn't sent yet
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      author: "reviewer",
      files: {},
    });
    await biff.fakes.githubHolds.create.mutate({ method: "conversation" });

    // When the reader opens its comments
    await page.goto("/pr/example/repo/1?comments=unread");

    // Then the dialog shows loading rather than claiming there are no comments
    await expect(
      page.getByRole("dialog").getByText("Loading comments…", { exact: true }),
    ).toBeVisible();
  });

  test("local polling installs a completed cold snapshot", async ({ page, biff }) => {
    // Given the reader's own PR, with feedback whose conversation GitHub hasn't sent yet
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      author: "reviewer",
      files: {},
    });
    await biff.fakes.comments.create.mutate({
      alias: "example/repo/1",
      author: "teammate",
      body: "Previously saved feedback",
    });
    const hold = await biff.fakes.githubHolds.create.mutate({ method: "conversation" });
    await page.goto("/pr/example/repo/1?comments=unread");
    await page.getByText("Loading comments…", { exact: true }).waitFor();

    // When GitHub answers
    await biff.fakes.githubHolds.delete.mutate(hold);

    // Then the reader sees the feedback without reopening the view
    await expect(page.getByText("Previously saved feedback", { exact: true })).toBeVisible();
  });

  test("Retry explicitly requests backend revalidation", async ({ page, biff }) => {
    // Given the reader's own PR, with saved feedback, whose last refresh failed
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      author: "reviewer",
      files: {},
    });
    await biff.fakes.comments.create.mutate({
      alias: "example/repo/1",
      author: "teammate",
      body: "Previously saved feedback",
    });
    await refreshConversation(biff);
    const failure = await biff.fakes.githubFailures.create.mutate({
      method: "conversation",
      message: "GitHub offline",
    });
    await refreshConversation(biff);
    await page.goto("/pr/example/repo/1?comments=unread");
    await page.getByText("Previously saved feedback", { exact: true }).waitFor();
    await activity(page, "Activity: 1 operation needs attention").click();
    // And GitHub is back
    await biff.fakes.githubFailures.delete.mutate(failure);

    // When the reader retries from the activity panel
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the server refreshes from GitHub, instead of the page merely rereading the failed cache
    await expect(activity(page, "Activity: 1 operation needs attention")).toHaveCount(0);
  });

  test("a newer local snapshot refreshes an open conversation", async ({ page, biff }) => {
    // Given the reader's own PR, with saved feedback, open in the browser
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      author: "reviewer",
      files: {},
    });
    const comment = await biff.fakes.comments.create.mutate({
      alias: "example/repo/1",
      author: "teammate",
      body: "Previously saved feedback",
    });
    await page.goto("/pr/example/repo/1?comments=unread");
    await page.getByText("Previously saved feedback", { exact: true }).waitFor();

    // When the comment is edited on GitHub, and another refresh imports it
    await biff.fakes.comments.update.mutate({
      alias: "example/repo/1",
      id: comment.id,
      body: "Updated feedback",
    });
    await refreshConversation(biff);

    // Then the open dialog updates through local polling
    await expect(page.getByText("Updated feedback", { exact: true })).toBeVisible();
  });
});

/**
 * Refresh the PR's saved reads from GitHub, as another tab's Retry would, and wait until it finishes.
 *
 * A failure is saved with the PR, and the next read reports it.
 */
async function refreshConversation(biff: Biff): Promise<void> {
  const pr = { repo: "example/repo", number: 1 };
  await biff.api.pr.conversation.query({ pr, refresh: true });
  await expect
    .poll(async () => (await biff.api.pr.conversation.query({ pr })).sync.refreshing)
    .toBe(false);
}
