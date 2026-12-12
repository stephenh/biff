import { expect, test } from "../support/server";
import { holdRequests } from "../support/requests";

test.describe("Touch review", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
  });

  test("advances to the next file before the approval saves", async ({ page, biff }) => {
    // Given a working copy with one change in each file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "a.ts": { after: "const a = 1;\n" }, "b.ts": { after: "const b = 2;\n" } },
    });
    // And an agent review of those changes
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    // And a slow approval save
    const held = await holdRequests(page, "review.saveApprovals");
    await page.goto("/workspaces");
    // When the reviewer opens the session and approves the first hunk
    await page.locator(`a[href$="?review=${session.id}"]`).tap();
    await page.locator("[data-biff-focused]").waitFor();
    await page.getByRole("button", { name: "Mark hunk reviewed" }).tap();
    await held.waitForHeld(1);
    // Then the next file's change is selected before the save completes
    await expect(page.locator("[data-biff-focused]")).toHaveText("const b = 2;");
    await held.release();
  });

  test("opens a comment on the tapped line on a tablet", async ({ page, biff }) => {
    // Given a two-line addition
    await page.setViewportSize({ width: 744, height: 1133 });
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "a.ts": { after: "const a = 1;\nconst b = 2;\n" } },
    });
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    // When the reviewer taps the second line and starts a comment
    await page.locator('[data-content] [data-line="2"]').tap();
    await page.getByRole("button", { name: "Comment on selected line" }).tap();
    // Then the composer targets the second line
    await expect(page.locator(".comment-coordinate")).toHaveText(":L2");
  });

  test("the dashboard shows progress saved on a different device", async ({
    page,
    biff,
    browser,
  }) => {
    // Given a reviewer who approved one of two hunks on a phone
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "review.ts": { after: "const a = 1;\n\nconst b = 2;\n" } },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/workspaces/fixture?review=${session.id}`);
    const saved = page.waitForResponse(
      (response) => response.url().includes("review.saveApprovals") && response.ok(),
    );
    await page.getByRole("button", { name: "Mark hunk reviewed" }).tap();
    await saved;
    // When a fresh browser opens the dashboard
    const tablet = await browser.newPage({
      viewport: { width: 744, height: 1133 },
      hasTouch: true,
    });
    try {
      await tablet.goto(`${biff.origin}/workspaces`);
      // Then the review link shows the persisted approval
      await expect(tablet.getByRole("link", { name: /1 of 2 hunks reviewed/ })).toBeVisible();
    } finally {
      await tablet.close();
    }
  });

  test("a reviewer can approve a file with no text hunks by touch", async ({ page, biff }) => {
    // Given a file that only changed permissions
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "run.sh": { before: "echo ok\n", after: "echo ok\n" } },
      patch: "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n",
    });
    await page.goto("/workspaces/fixture");
    // When the reviewer taps the file toggle
    const toggle = page.getByRole("button", { name: "File reviewed", exact: true });
    await toggle.tap();
    // Then the file is marked reviewed
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
  });

  test("excludes import-only edits when the import starts outside the patch", async ({
    page,
    biff,
  }) => {
    // Given an edit in the middle of a long import
    const before =
      "import {\n A,\n B,\n C,\n D,\n E,\n F,\n G,\n H,\n I,\n J,\n K,\n} from './names';\n";
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "names.ts": { before, after: before.replace(" F,", " Foo,") } },
    });
    // And an active session for that edit
    await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    // When the dashboard opens
    await page.goto("/workspaces");
    // Then the import does not need review
    await expect(page.getByText("No reviewable hunks")).toBeVisible();
  });
});
