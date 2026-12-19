import { expect, test } from "../support/server";

test.describe("Mobile pull request links", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("an approval from a direct link belongs to the GitHub PR", async ({ page, biff }) => {
    // Given a PR without a working copy or an agent session
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/project/12",
      title: "Update the greeting",
      author: "reviewer",
      head: "a".repeat(40),
      base: "b".repeat(40),
      files: { "hello.ts": { after: "const hello = true;\n" } },
    });
    // When the reviewer approves the change from the mobile link
    await page.goto("/mobile/pr/example/project/12");
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    // Then Biff records the approval against the PR
    const review = { repo: "example/project", number: 12 };
    await expect.poll(() => biff.api.review.approvals.query({ review })).toHaveLength(1);
  });

  test("a mobile comment stays in the PR's Biff discussion", async ({ page, biff }) => {
    // Given a PR with one added line
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/project/13",
      title: "Update the title",
      author: "reviewer",
      head: "c".repeat(40),
      base: "b".repeat(40),
      files: { "README.md": { after: "# Welcome\n" } },
    });
    // When the reviewer comments on that line
    await page.goto("/mobile/pr/example/project/13");
    await page.locator('[data-content] [data-line="1"]').tap();
    await page.getByLabel("Inline comment").fill("Mention the project here.");
    await page.getByRole("button", { name: "Save locally" }).tap();
    await page.getByLabel("Inline comment").waitFor({ state: "hidden" });
    // Then the PR's local thread points at the head shown on the phone
    const discussion = await biff.api.review.discussion.query({
      review: { repo: "example/project", number: 13 },
    });
    expect(discussion.threads).toMatchObject([
      {
        kind: "biff",
        anchor: { path: "README.md", line: 1, commitId: "c".repeat(40) },
        messages: [{ body: "Mention the project here." }],
      },
    ]);
  });

  test("the phone keeps follow-ups in the private conversation", async ({ page, biff }) => {
    // Given a mobile reader asking about the newly added title
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/project/13",
      title: "Update the title",
      author: "reviewer",
      head: "c".repeat(40),
      base: "b".repeat(40),
      files: { "README.md": { after: "# Welcome\n" } },
    });
    await page.goto("/mobile/pr/example/project/13");
    await page.locator('[data-content] [data-line="1"]').tap();
    await page.getByLabel("Inline comment").fill("Why this title?");
    await page.getByRole("button", { name: "Ask AI" }).tap();
    await page.getByText("Claude's answer", { exact: true }).first().waitFor();
    // When they reply from the same dialog
    await page.getByLabel("AI question").fill("What was there before?");
    await page.getByRole("button", { name: "Ask AI" }).tap();
    // Then the saved thread contains both answers
    await expect
      .poll(async () =>
        (
          await biff.api.review.discussion.query({
            review: { repo: "example/project", number: 13 },
          })
        ).threads[0].messages.map((message) => message.body),
      )
      .toEqual(["Why this title?", "Claude's answer", "What was there before?", "Claude's answer"]);
  });

  test("the mobile preview keeps the private question visible after Claude answers", async ({
    page,
    biff,
  }) => {
    // Given an answered question about the new title
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/project/13",
      title: "Update the title",
      author: "reviewer",
      head: "c".repeat(40),
      base: "b".repeat(40),
      files: { "README.md": { after: "# Welcome\n" } },
    });
    const pr = { repo: "example/project", number: 13 };
    await biff.api.pr.openDiff.query({ pr });
    await biff.api.insights.ask.mutate({
      pr,
      path: "README.md",
      side: "RIGHT",
      line: 1,
      commitId: "c".repeat(40),
      baseCommitId: "b".repeat(40),
      body: "Why this title?",
      submissionId: crypto.randomUUID(),
    });
    // When the reviewer returns to the hunk on a phone
    await page.goto("/mobile/pr/example/project/13");
    // Then the preview identifies both the question and its status
    await expect(page.locator(".mobile-edit .mobile-threads button")).toHaveAccessibleName(
      /AI · Answered.*Why this title/,
    );
  });
});
