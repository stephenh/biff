import type { Page } from "@playwright/test";
import { expect, test, type Biff } from "../support/server";

test.describe("Agent review updates", () => {
  test.use({ reducedMotion: "reduce" });

  test("the diff stays the same when the agent edits the code", async ({ page, biff }) => {
    // Given a reader looking at an agent's review
    const session = await startReview(biff);
    await openReview(page, `/workspaces/fixture?review=${session}`);
    // When the agent changes the line on screen
    await edit(biff, session);
    await page.getByRole("status", { name: "Review update" }).waitFor();
    // Then the reader still sees the line they were reading
    await expect(addedLine(page)).toHaveText("const size = 1;");
  });

  test("the reader can load the agent's edit from the toolbar", async ({ page, biff }) => {
    // Given a reader whose agent has changed the code
    const session = await startReview(biff);
    await openReview(page, `/workspaces/fixture?review=${session}`);
    await edit(biff, session);
    // When the reader loads the update
    await page.getByRole("button", { name: "Update available" }).click();
    // Then the diff shows the agent's edit
    await expect(addedLine(page)).toHaveText("const size = 2;");
  });

  test("the notice goes away once the reader loads the update", async ({ page, biff }) => {
    // Given a reader whose agent has changed the code
    const session = await startReview(biff);
    await openReview(page, `/workspaces/fixture?review=${session}`);
    await edit(biff, session);
    // When the reader loads the update
    await page.getByRole("button", { name: "Update available" }).click();
    // Then the notice is gone
    await expect(page.getByRole("status", { name: "Review update" })).toHaveCount(0);
  });

  test("a comment on the older diff still reaches the agent", async ({ page, biff }) => {
    // Given a reader who hasn't loaded the agent's edit
    const session = await startReview(biff);
    await openReview(page, `/workspaces/fixture?review=${session}`);
    await edit(biff, session);
    await page.getByRole("status", { name: "Review update" }).waitFor();
    // When the reader comments on the line they see
    await addedLine(page).click();
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment").fill("Why 1?");
    await page.getByRole("button", { name: "Save locally" }).click();
    await expect(page.getByLabel("Inline comment")).toHaveCount(0);
    // Then the agent gets the comment and the reader's version of the line
    expect((await biff.api.agentSessions.get.query({ id: session })).threads).toMatchObject([
      { anchor: { excerpt: "const size = 1;" }, messages: [{ body: "Why 1?" }] },
    ]);
  });

  test("an unsent comment blocks loading the agent's edit", async ({ page, biff }) => {
    // Given a reader who closed a comment on line 1 without sending it
    const session = await startReview(biff);
    await openReview(page, `/workspaces/fixture?review=${session}`);
    await addedLine(page).click();
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment").fill("Why 1?");
    await page.keyboard.press("Escape");
    // When the agent changes the code
    await edit(biff, session);
    // Then the update button is disabled, so the comment can't end up on different code
    await expect(page.getByRole("button", { name: "Update available" })).toBeDisabled();
  });

  test("the diff changes at once when the session moves to another review", async ({
    page,
    biff,
  }) => {
    // Given a reader looking at the session that an agent started for its PR
    const alias = "example/project/12";
    const pr = { repo: "example/project", number: 12 };
    await biff.fakes.workingCopies.create.mutate({ id: "fixture", files });
    await biff.fakes.pullRequests.create.mutate({ alias, headRef: "feature", files });
    const { id, reviewId } = await biff.fakes.agentSessions.create.mutate({
      workingCopy: "fixture",
      pr,
    });
    await openReview(page, `/workspaces/fixture?review=${id}`);
    // And the PR merged, which ended its review
    await biff.fakes.pullRequests.update.mutate({ alias, state: "MERGED" });
    await biff.api.pr.openDiff.query({ pr });
    // When the agent continues with new work, which has its own review
    await edit(biff, id);
    expect((await biff.api.agentSessions.get.query({ id })).reviewId).not.toBe(reviewId);
    // Then the reader sees the new review's diff, so the server accepts comments on it
    await expect(addedLine(page)).toHaveText("const size = 2;");
  });

  test("the mobile diff stays the same when the agent edits the code", async ({ page, biff }) => {
    // Given a reader looking at an agent's review on their phone
    const session = await startReview(biff);
    await page.setViewportSize({ width: 390, height: 844 });
    await openReview(page, `/mobile/${session}`);
    // When the agent changes the line on screen
    await edit(biff, session);
    await page.getByRole("button", { name: "Update available" }).waitFor();
    // Then the reader still sees the line they were reading
    await expect(addedLine(page)).toHaveText("const size = 1;");
  });
});

const files = { "a.ts": { after: "const size = 1;\n" } };

/** Start an agent's review of a working copy that adds one line to `a.ts`. Returns its ID. */
async function startReview(biff: Biff): Promise<string> {
  await biff.fakes.workingCopies.create.mutate({ id: "fixture", files });
  return (await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" })).id;
}

/**
 * Open the review, and wait for the page's first refresh to end.
 *
 * Before that, the page shows the agent's edits at once, without an update notice.
 */
async function openReview(page: Page, url: string): Promise<void> {
  const refreshed = page.waitForResponse(/agentSessions\.refresh/);
  await page.goto(url);
  await (await refreshed).finished();
  await addedLine(page).waitFor();
}

/** Change the added line as the agent, and refresh the review as `biff review refresh` does. */
async function edit(biff: Biff, session: string): Promise<void> {
  await biff.fakes.workingCopies.update.mutate({
    id: "fixture",
    files: { "a.ts": { after: "const size = 2;\n" } },
  });
  await biff.api.agentSessions.refresh.mutate({ id: session });
}

/** The one line that the review adds. */
function addedLine(page: Page) {
  return page.locator('[data-line][data-line-type="change-addition"]');
}
