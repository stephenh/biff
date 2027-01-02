import type { Page } from "@playwright/test";
import { syncInbox } from "../support/inbox";
import { failRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";
import { syncPullRequest } from "../support/pullRequests";

test.describe("send to agent", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("a private comment on a PR reaches the attached agent", async ({ page, biff }) => {
    // Given a PR whose agent attached to it
    await createPullRequest(biff);
    const session = await attachAgent(biff);
    await page.goto(`/pr/${alias}`);
    // When the reader writes a comment and sends it to the agent
    await openComposer(page);
    await page.getByLabel("Inline comment").fill("Rename this");
    await page.getByRole("button", { name: "Send to agent" }).click();
    await expect(page.getByLabel("Inline comment")).toHaveCount(0);
    // Then the agent's session has the comment
    expect((await biff.api.agentSessions.get.query({ id: session })).threads).toMatchObject([
      { kind: "biff", anchor: { path, line: 1 }, messages: [{ body: "Rename this" }] },
    ]);
  });

  test("a private comment from the mobile page reaches the attached agent", async ({
    page,
    biff,
  }) => {
    // Given a PR whose agent attached to it
    await createPullRequest(biff);
    const session = await attachAgent(biff);
    await page.goto(`/mobile/pr/${alias}`);
    // When the reader sends a comment from their phone
    await page.locator('[data-line-type="change-addition"][data-line="1"]').click();
    await page.getByLabel("Inline comment").fill("Rename this");
    await page.getByRole("button", { name: "Send to agent" }).click();
    await expect(page.getByLabel("Inline comment")).toHaveCount(0);
    // Then the agent's session has the comment
    expect((await biff.api.agentSessions.get.query({ id: session })).threads).toMatchObject([
      { messages: [{ body: "Rename this" }] },
    ]);
  });

  test("an open composer offers Send to agent when an agent attaches", async ({ page, biff }) => {
    // Given a reader who is commenting on a PR without an agent
    await createPullRequest(biff);
    await page.goto(`/pr/${alias}`);
    await openComposer(page);
    await expect(page.getByRole("button", { name: "Ask AI" })).toBeVisible();
    // When the PR's agent attaches
    await attachAgent(biff);
    // Then the composer offers the agent in place of Ask AI
    await expect(page.getByRole("button", { name: "Send to agent" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Ask AI" })).toHaveCount(0);
  });

  test("Ask AI returns when the agent's session finishes", async ({ page, biff }) => {
    // Given a reader commenting on a PR with an attached agent
    await createPullRequest(biff);
    const session = await attachAgent(biff);
    await page.goto(`/pr/${alias}`);
    await openComposer(page);
    await expect(page.getByRole("button", { name: "Send to agent" })).toBeVisible();
    // When the session finishes
    await biff.api.agentSessions.finish.mutate({ id: session });
    // Then the composer offers Ask AI again
    await expect(page.getByRole("button", { name: "Ask AI" })).toBeVisible();
  });

  test("a comment that fails to send stays in the composer", async ({ page, biff }) => {
    // Given a PR with an attached agent, and a server that rejects the comment
    await createPullRequest(biff);
    await attachAgent(biff);
    const failed = await failRequests(page, "review.createThread", "Agent unreachable");
    await page.goto(`/pr/${alias}`);
    await openComposer(page);
    await page.getByLabel("Inline comment").fill("Rename this");
    // When the reader sends it
    await page.getByRole("button", { name: "Send to agent" }).click();
    await page
      .locator(".activity-panel .activity-failure")
      .filter({ hasText: "Agent unreachable" })
      .first()
      .waitFor({ state: "attached" });
    await failed.stop();
    // Then the reader still has their text
    await expect(page.getByLabel("Inline comment")).toHaveValue("Rename this");
  });

  test("a private comment on an older diff still reaches the agent", async ({ page, biff }) => {
    // Given a reader drafting a comment on a PR with an attached agent
    await createPullRequest(biff);
    const session = await attachAgent(biff);
    await page.goto(`/pr/${alias}`);
    await openComposer(page);
    await page.getByLabel("Inline comment").fill("Rename this");
    // And the agent pushes a commit that adds a line above the reader's comment
    await pushLineAbove(biff);
    // When the reader sends the comment without reloading
    await page.getByRole("button", { name: "Send to agent" }).click();
    await expect(page.getByLabel("Inline comment")).toHaveCount(0);
    // Then the agent's session has the comment
    expect((await biff.api.agentSessions.get.query({ id: session })).threads).toMatchObject([
      { messages: [{ body: "Rename this" }] },
    ]);
  });

  test("a private comment keeps its line in the open diff after a push", async ({ page, biff }) => {
    // Given a reader who sent the agent a comment on line 1
    await createPullRequest(biff);
    await attachAgent(biff);
    await page.goto(`/pr/${alias}`);
    await sendComment(page, "Rename this");
    // When the agent's push moves the code to line 2 and the reader returns to the tab
    await pushLineAbove(biff);
    await showUpdate(page);
    // Then the comment is still on line 1 of the open diff
    await expect(
      page.getByRole("button", { name: /Open comments on line 1: .*Rename this/ }),
    ).toBeVisible();
  });

  test("a private thread's dialog doesn't call it outdated after a push", async ({
    page,
    biff,
  }) => {
    // Given a reader who opened the dialog for their comment to the agent
    await createPullRequest(biff);
    await attachAgent(biff);
    await page.goto(`/pr/${alias}`);
    await sendComment(page, "Rename this");
    await page.locator('[data-biff-comment-preview][data-thread-type="local"]').click();
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).waitFor();
    // When the agent's push moves the code to line 2 and the reader returns to the tab
    await pushLineAbove(biff);
    await showUpdate(page);
    // Then the dialog doesn't call the comment outdated
    await expect(page.getByText("Outdated snapshot")).toHaveCount(0);
  });

  test("the line under the code says who sent an unread reply", async ({ page, biff }) => {
    // Given a reader who sent the agent a comment
    await createPullRequest(biff);
    const session = await attachAgent(biff);
    await page.goto(`/pr/${alias}`);
    await sendComment(page, "Rename this");
    // When the agent replies
    await reply(biff, session, "Done");
    // Then the reader sees who replied without opening the thread
    await expect(
      page.locator('[data-biff-comment-preview][data-thread-type="local"]'),
    ).toHaveAccessibleName("Open comments on line 1: Local · Agent replied: Rename this");
  });

  test("the inbox shows an agent's unread reply, and clears it once read", async ({
    page,
    biff,
  }) => {
    // Given a reader who sent the agent a comment, and the agent's private reply
    await createPullRequest(biff);
    const session = await attachAgent(biff);
    await page.goto(`/pr/${alias}`);
    await sendComment(page, "Rename this");
    await reply(biff, session, "Done");
    await syncInbox(biff);
    // When the reader opens the thread from the PR's unread badge in the inbox, and marks it read
    await page.goto("/prs");
    const badge = page.getByRole("button", { name: "1 unread threads on PR 12", exact: true });
    await badge.click();
    await page.locator(".file-comment-thread").getByText("Rename this").click();
    await page.getByRole("button", { name: "Mark comment read", exact: true }).click();
    // Then the PR's row no longer shows an unread badge
    await expect(page.locator(".unread-thread-trigger")).toHaveCount(0);
  });

  test("the mobile page offers to load a newly pushed commit", async ({ page, biff }) => {
    // Given a reader who sent the agent a comment from their phone
    await createPullRequest(biff);
    const session = await attachAgent(biff);
    await page.goto(`/mobile/pr/${alias}`);
    await page.locator('[data-line-type="change-addition"][data-line="1"]').click();
    await page.getByLabel("Inline comment").fill("Rename this");
    await page.getByRole("button", { name: "Send to agent" }).click();
    await expect(page.getByLabel("Inline comment")).toHaveCount(0);
    // When the agent pushes its fix and replies
    await pushLineAbove(biff);
    await reply(biff, session, "Done");
    // Then the reader can load the new commit when they are ready
    await expect(page.getByRole("button", { name: "1 new commit", exact: true })).toBeEnabled();
  });

  test("a reply to the agent goes back to its session", async ({ page, biff }) => {
    // Given an agent that answered the reader's comment
    await createPullRequest(biff);
    const session = await attachAgent(biff);
    await page.goto(`/pr/${alias}`);
    await openComposer(page);
    await page.getByLabel("Inline comment").fill("Rename this");
    await page.getByRole("button", { name: "Send to agent" }).click();
    await expect(page.getByLabel("Inline comment")).toHaveCount(0);
    await reply(biff, session, "To what?");
    // When the reader replies in the thread
    await page.locator('[data-biff-comment-preview][data-thread-type="local"]').click();
    await page.getByRole("textbox", { name: "Thread reply", exact: true }).fill("To limit");
    await page.getByRole("button", { name: "Send to agent" }).click();
    await expect(page.getByRole("textbox", { name: "Thread reply", exact: true })).toHaveCount(0);
    // Then the agent's session has the reply
    expect((await biff.api.agentSessions.get.query({ id: session })).threads).toMatchObject([
      { messages: [{ body: "Rename this" }, { body: "To what?" }, { body: "To limit" }] },
    ]);
  });
});

const alias = "example/project/12";
const path = "a.ts";
const files = { [path]: { before: "const old = 1;\n", after: "const size = 1;\n" } };

/** Open my PR 12 from the bookmark `feature`, which changes line 1 of `a.ts`. */
async function createPullRequest(biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "Rename a constant",
    author: "reviewer",
    headRef: "feature",
    files,
  });
}

/**
 * Attach an OpenCode conversation to PR 12, as `biff review start --pr` does. Returns the session's
 * ID.
 */
async function attachAgent(biff: Biff): Promise<string> {
  await biff.fakes.workingCopies.create.mutate({ id: "fixture", files });
  const session = await biff.fakes.agentSessions.create.mutate({
    workingCopy: "fixture",
    pr: { repo: "example/project", number: 12 },
    agentSession: "opencode:ses_author",
  });
  return session.id;
}

/** Open the composer on the PR's added line. */
async function openComposer(page: Page): Promise<void> {
  await page
    .locator('[data-line-type="change-addition"][data-line="1"]')
    .click({ position: { x: 10, y: 5 } });
  await page.keyboard.press("c");
  await page.getByLabel("Inline comment").waitFor();
}

/** Send the agent a comment on the PR's added line, and wait for the composer to close. */
async function sendComment(page: Page, body: string): Promise<void> {
  await openComposer(page);
  await page.getByLabel("Inline comment").fill(body);
  await page.getByRole("button", { name: "Send to agent" }).click();
  await expect(page.getByLabel("Inline comment")).toHaveCount(0);
}

/** Reply to the reader's comment as the agent. */
async function reply(biff: Biff, session: string, body: string): Promise<void> {
  const { threads } = await biff.api.agentSessions.get.query({ id: session });
  await biff.api.agentSessions.reply.mutate({
    id: session,
    threadId: threads[0]!.id,
    body,
    submissionId: crypto.randomUUID(),
  });
}

/** Push a commit that adds a line above the PR's changed line, and have Biff sync it. */
async function pushLineAbove(biff: Biff): Promise<void> {
  await biff.fakes.pushes.create.mutate({
    alias,
    files: { [path]: { before: "const old = 1;\n", after: "// Sizes\nconst size = 1;\n" } },
  });
  await syncPullRequest(biff, { repo: "example/project", number: 12 });
}

/** Return to the tab, which makes it check for a synced push, and wait for its "PR update" notice. */
async function showUpdate(page: Page): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByRole("status", { name: "PR update", exact: true }).waitFor();
}
