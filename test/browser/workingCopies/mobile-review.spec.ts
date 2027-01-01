import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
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
    await page.goto("/mobile");
    // When the reviewer opens the session and approves the first hunk
    await page.locator(`a[href="/mobile/${session.id}"]`).tap();
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    await held.waitForHeld(1);
    // Then the next file's change is selected before the save completes
    await expect(page.locator("[data-content] [data-line]")).toHaveText(["const b = 2;"]);
    await held.release();
  });

  test("opens a comment on the tapped line on a tablet", async ({ page, biff }) => {
    // Given a two-line addition
    await page.setViewportSize({ width: 744, height: 1133 });
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "a.ts": { after: "const a = 1;\nconst b = 2;\n" } },
    });
    // And an open agent review
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    // When the reviewer taps the second line
    await page.locator('[data-content] [data-line="2"]').tap();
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
    await page.goto(`/mobile/${session.id}`);
    const saved = page.waitForResponse(
      (response) => response.url().includes("review.saveApprovals") && response.ok(),
    );
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    await saved;
    // When a fresh browser opens the dashboard
    const tablet = await browser.newPage({
      viewport: { width: 744, height: 1133 },
      hasTouch: true,
    });
    try {
      await tablet.goto(`${biff.origin}/mobile`);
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
    // And an open agent review
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    // When the reviewer approves the mode change
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    // Then the review is complete
    await expect(page.getByRole("progressbar", { name: "Review progress" })).toHaveJSProperty(
      "position",
      1,
    );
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
    await page.goto("/mobile");
    // Then the import does not need review
    await expect(page.getByText("No reviewable hunks")).toBeVisible();
  });

  test("keeps both edits in reading order when advancing to the second hunk", async ({
    page,
    biff,
  }) => {
    // Given two functions in a newly added file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "demo.ts": { after: "function first() {}\n\nfunction second() {}\n" } },
    });
    // And a review open on the first function
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    // When the reviewer skips ahead
    await page.getByRole("button", { name: "Next hunk" }).tap();
    // Then both functions are still in reading order
    await expect(page.locator("[data-content]")).toHaveText([
      "function first() {}",
      "function second() {}",
    ]);
  });

  test("a comment on a deletion keeps its original line in the session discussion", async ({
    page,
    biff,
  }) => {
    // Given a deletion with more leading context than the mobile reader shows
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: {
        "list.txt": {
          before: "one\ntwo\nthree\nfour\nfive\nsix\n",
          after: "one\ntwo\nthree\nfour\nsix\n",
        },
      },
    });
    // And a phone showing the edit
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    // When the reviewer comments on the removed line and opens Threads
    await page.locator("[data-content] [data-line]").filter({ hasText: "five" }).tap();
    await page.getByLabel("Inline comment").fill("Why remove this?");
    await page.getByRole("button", { name: "Send", exact: true }).tap();
    await page.getByLabel("Inline comment").waitFor({ state: "hidden" });
    await page.getByRole("button", { name: /Threads ·/ }).tap();
    // Then the discussion identifies line five in the original file
    await expect(page.getByRole("button", { name: /list.txt:5.*Why remove this/ })).toBeVisible();
  });

  test("the inbox updates when an approval finishes after leaving the reader", async ({
    page,
    biff,
  }) => {
    // Given a review with an approval still in flight
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "demo.ts": { after: "const answer = 42;\n" } },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    const held = await holdRequests(page, "review.saveApprovals");
    await page.goto(`/mobile/${session.id}`);
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    await held.waitForHeld(1);
    // When the reviewer returns to the inbox before the server saves the approval
    await page.getByRole("link", { name: "‹ Reviews" }).tap();
    await page.getByText("0 of 1 hunk reviewed").waitFor();
    await held.release();
    // Then the inbox shows the saved approval without a manual refresh
    await expect(page.getByText("1 of 1 hunk reviewed")).toBeVisible();
  });

  test("Approve marks only the selected hunk as reviewed", async ({ page, biff }) => {
    // Given two edits in the same file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "demo.ts": { after: "const a = 1;\n\nconst b = 2;\n" } },
    });
    // And a review open on the first edit
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    // When the reviewer selects the second hunk and approves it
    await page.getByRole("button", { name: "Hunk 2 Unreviewed" }).tap();
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    // Then both headers show their status and only the second says Reviewed
    const headers = page.getByRole("button", { name: /^Hunk \d/ });
    await expect(headers).toHaveText([/^Hunk 1\s*Unreviewed$/, /^Hunk 2\s*Reviewed$/]);
  });
  test("neighboring hunks show their shared context only once", async ({ page, biff }) => {
    // Given two changes separated by a single unchanged line
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "list.txt": { before: "one\nmiddle\nthree\n", after: "first\nmiddle\nlast\n" } },
    });
    // And a review of the file
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    // When the reviewer opens the file
    await page.goto(`/mobile/${session.id}`);
    // Then the unchanged line appears once between the edits
    await expect(page.locator("[data-content] [data-line]")).toHaveText([
      "one",
      "first",
      "middle",
      "three",
      "last",
    ]);
  });

  test("scrolling past a long hunk selects the visible edit for review", async ({ page, biff }) => {
    // Given two hunks taller than the phone screen
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "list.txt": { after: "one\n".repeat(40) + "\n" + "two\n".repeat(40) } },
    });
    // And the first hunk selected
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    // When the reviewer scrolls to the end of the file
    await page.locator("[data-content] [data-line]").last().scrollIntoViewIfNeeded();
    // Then the header identifies the second hunk
    await expect(page.getByText("Hunk 2 of 2")).toBeVisible();
  });

  test("resuming a file reveals the first unreviewed hunk below a long edit", async ({
    page,
    biff,
  }) => {
    // Given a long edit followed by a shorter one
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "list.txt": { after: "first\n".repeat(40) + "\nsecond\n" } },
    });
    // And the first edit already reviewed
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    const saved = page.waitForResponse(
      (response) => response.url().includes("review.saveApprovals") && response.ok(),
    );
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    await saved;
    // When the reviewer reloads from the mobile header
    const reload = page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame());
    await page.getByRole("button", { name: "Reload Biff" }).tap();
    await reload;
    // Then the next edit is on screen above the toolbar
    await expect(
      page.locator("[data-content] [data-line]").filter({ hasText: "second" }),
    ).toBeInViewport({ ratio: 1 });
  });
  test("keeps the tapped line above the composer when the viewport shrinks", async ({
    page,
    biff,
  }) => {
    // Given a line near the bottom of a long diff
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "list.txt": { after: "one\n".repeat(40) } },
    });
    // And an open review
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    const line = page.locator('[data-content] [data-line="30"]');
    // When the reviewer taps the line and the viewport shrinks
    await line.tap();
    await page.getByLabel("Inline comment").fill("Why?");
    await page.setViewportSize({ width: 390, height: 390 });
    // Then the selected line stays visible in the scrollable code pane
    await expect(page.locator('[data-content] [data-line="30"][data-biff-pinned]')).toBeInViewport({
      ratio: 1,
    });
  });

  test("the inline composer replaces the review controls", async ({ page, biff }) => {
    // Given a review on a phone
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "demo.ts": { after: "let a = 1;\n" } },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    // When the reviewer starts a comment
    await page.locator("[data-content] [data-line]").tap();
    await page.getByLabel("Inline comment").waitFor();
    // Then neither a modal nor the review toolbar occupies the screen
    await expect(page.locator("dialog[open], .mobile-controls:visible")).toHaveCount(0);
  });

  test("closing the composer and reopening the same line restores the draft", async ({
    page,
    biff,
  }) => {
    // Given an open review
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "a.ts": { after: "let a = 1;\n" } },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    // And an unsent comment
    const line = page.locator("[data-content] [data-line]");
    await line.tap();
    const composer = page.getByLabel("Inline comment");
    await composer.fill("Why use let?");
    // When the reviewer closes the composer and returns to the line
    await page.getByRole("button", { name: "Close comment thread" }).tap();
    await page.getByRole("button", { name: "Approve hunk" }).waitFor();
    await line.tap();
    // Then the original draft is ready to send
    await expect(composer).toHaveValue("Why use let?");
  });

  test("keeps Send visible for multiline drafts on short screens", async ({ page, biff }) => {
    // Given an open review with a short visual viewport
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "a.ts": { after: "let a = 1;\n" } },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    await page.locator("[data-content] [data-line]").tap();
    await page.setViewportSize({ width: 640, height: 230 });
    // When the reviewer types more lines than fit in the composer
    await page.getByLabel("Inline comment").fill("one\ntwo\nthree\nfour\nfive\nsix");
    // Then Send remains fully visible
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeInViewport({
      ratio: 1,
    });
  });

  test("next unreviewed skips an approved hunk without approving the current one", async ({
    page,
    biff,
  }) => {
    // Given four hunks across two files
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: {
        "a.ts": { after: "const a = 1;\n\nconst b = 2;\n" },
        "b.ts": { after: "const c = 3;\n\nconst d = 4;\n" },
      },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    // And the second hunk approved
    await page.getByRole("button", { name: "Next hunk" }).tap();
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    await page.getByRole("button", { name: "Go to file" }).tap();
    await page.getByRole("option", { name: /a\.ts/ }).tap();
    // When the reviewer jumps forward from the first hunk
    await page.getByRole("button", { name: "Next unreviewed hunk" }).tap();
    // Then the header shows hunk 3 and the progress bar shows one of four hunks reviewed
    await expect(page.getByText("Hunk 3 of 4")).toBeVisible();
    await expect(page.getByRole("progressbar", { name: "Review progress" })).toHaveAttribute(
      "value",
      "1",
    );
  });

  test("previous unreviewed wraps past an approved final hunk", async ({ page, biff }) => {
    // Given four hunks in one file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: {
        "a.ts": { after: "const a = 1;\n\nconst b = 2;\n\nconst c = 3;\n\nconst d = 4;\n" },
      },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    // And the reviewer has approved the last hunk and returned to the first
    await page.getByRole("button", { name: "Hunk 4 Unreviewed" }).tap();
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    // When the reviewer jumps backward
    await page.getByRole("button", { name: "Previous unreviewed hunk" }).tap();
    // Then the third hunk is selected
    await expect(page.getByRole("button", { name: "Hunk 3 Unreviewed" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("the mobile reader shows distinct mode changes for a deletion and its replacement", async ({
    page,
    biff,
  }) => {
    // Given Git replaces an executable with a symlink
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { a: { before: "echo hello\n", after: "target\n" } },
      patch: readFileSync(new URL("../../fixtures/type-change.patch", import.meta.url), "utf8"),
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    // When the reviewer opens the review
    await page.goto(`/mobile/${session.id}`);
    // Then the deletion and replacement each show their own mode
    await expect(page.locator(".mobile-edit article > pre")).toHaveText([
      "deleted file mode 100755",
      "new file mode 120000",
    ]);
  });

  test("the mobile picker separates text and shares metadata at the same path", async ({
    page,
    biff,
  }) => {
    // Given the reader approves the executable's deletion
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { a: { before: "echo hello\n", after: "target\n" } },
      patch: readFileSync(new URL("../../fixtures/type-change.patch", import.meta.url), "utf8"),
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    // When the reader opens the picker from the new symlink
    await page.getByRole("button", { name: "Go to file" }).tap();
    // Then each entry counts its own text and both metadata changes
    await expect(page.getByRole("option")).toHaveText([/1\/3/, /0\/3/]);
    await expect(page.getByRole("option").last()).toHaveAttribute("aria-selected", "true");
  });

  test("the file picker shows unfinished files first with their hunk counts", async ({
    page,
    biff,
  }) => {
    // Given a finished file and a partially reviewed file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: {
        "a.ts": { after: "const a = 1;\n" },
        "b.ts": { after: "const b = 2;\n\nconst c = 3;\n" },
      },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    // When the reviewer opens the file picker
    await page.getByRole("button", { name: "Go to file" }).tap();
    // Then each file appears once, with the unfinished file first
    await expect(page.getByRole("option")).toHaveText([/b\.ts.*1\/2/, /a\.ts.*1\/1/]);
  });

  test("picking a partially reviewed file skips its approved first hunk", async ({
    page,
    biff,
  }) => {
    // Given two files with the first hunk of a.ts approved
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: {
        "a.ts": { after: "const a = 1;\n\nconst b = 2;\n" },
        "b.ts": { after: "const c = 3;\n" },
      },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    // And the reviewer has moved to b.ts
    await page.getByRole("button", { name: "Next hunk" }).tap();
    // When the reviewer returns to a.ts
    await page.getByRole("button", { name: "Go to file" }).tap();
    await page.getByRole("option", { name: /a\.ts/ }).tap();
    // Then the second hunk is ready for review
    await expect(page.getByRole("button", { name: "Hunk 2 Unreviewed" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("the file button shows progress for only the current file", async ({ page, biff }) => {
    // Given a two-hunk file followed by another file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: {
        "a.ts": { after: "const a = 1;\n\nconst b = 2;\n" },
        "b.ts": { after: "const c = 3;\n" },
      },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    // When the reviewer approves the first hunk
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    // Then the file button shows one of two hunks, rather than one of three
    await expect(page.getByRole("button", { name: "Go to file" })).toHaveText(/1\/2\s*a\.ts/);
  });

  test("returning to an approved hunk keeps it dim beside an unreviewed edit", async ({
    page,
    biff,
  }) => {
    // Given two edits in one file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "demo.ts": { after: "const a = 1;\n\nconst b = 2;\n" } },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    // And the reviewer approves the first edit
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    // When the reviewer selects it again
    await page.getByRole("button", { name: "Previous hunk" }).tap();
    // Then only the approved line is dim
    const edits = page
      .locator('[data-line][data-line-type="change-addition"]')
      .filter({ hasText: "const" });
    await expect(edits.first()).toHaveCSS("opacity", "0.58");
    await expect(edits.last()).toHaveCSS("opacity", "1");
    await expect(edits.first()).toHaveCSS("background-image", /linear-gradient/);
    await expect(edits.last()).toHaveCSS("background-image", "none");
    await expect(page.getByRole("article").last().locator("pre code").first()).toHaveCSS(
      "background-color",
      "rgb(0, 0, 0)",
    );
  });

  test("undo restores the bright focus bar on the same hunk", async ({ page, biff }) => {
    // Given a single hunk that stays selected after approval
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "demo.ts": { after: "const a = 1;\n" } },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    const hunk = page.getByRole("article");
    // And the reviewer approves it
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    await expect(hunk).toHaveCSS("border-left-color", "rgb(72, 132, 98)", { pseudo: "after" });
    // When the reviewer undoes the approval
    await page.getByRole("button", { name: "Undo hunk approval" }).tap();
    // Then the focus bar returns to bright green
    await expect(hunk).toHaveCSS("border-left-color", "rgb(167, 230, 191)", { pseudo: "after" });
  });

  test("approval dims the unchanged paragraph after a README edit", async ({ page, biff }) => {
    // Given an added list followed by an unchanged paragraph
    const paragraph = "You can keep typing while the agent edits.";
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: {
        "README.md": { before: `${paragraph}\n`, after: `- Approve the hunk.\n\n${paragraph}\n` },
      },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    // When the reviewer approves the list
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    // Then the trailing context dims with it
    const context = page.locator("[data-content] [data-line]").filter({ hasText: paragraph });
    await expect(context).toHaveCSS("opacity", "0.58");
  });

  test("scrolling past the first hunk selects a short second hunk above the midpoint", async ({
    page,
    biff,
  }) => {
    // Given a short heading between two longer paragraphs
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: {
        "README.md": {
          after: `${"first ".repeat(100)}\n\n## Heading\n\n${"third ".repeat(200)}\n`,
        },
      },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    await waitForCode(page, 3);
    // When the reviewer scrolls the heading to the top with the third hunk below it
    await page
      .getByRole("article")
      .nth(1)
      .evaluate((hunk) => hunk.scrollIntoView({ block: "start" }));
    // Then Biff selects the heading instead of skipping to the third hunk
    await expect(page.getByRole("button", { name: "Hunk 2 Unreviewed" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("a short hunk takes focus while the previous paragraph is still visible", async ({
    page,
    biff,
  }) => {
    // Given a short heading between long edits
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: {
        "README.md": { after: `${"first\n".repeat(40)}\n## Heading\n\n${"third\n".repeat(40)}` },
      },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    await waitForCode(page, 3);
    // When the heading reaches a quarter of the way down the pane
    await page.getByRole("region", { name: "File hunks" }).evaluate((pane) => {
      const heading = pane.querySelectorAll("article")[1];
      pane.scrollTop +=
        heading.getBoundingClientRect().top -
        pane.getBoundingClientRect().top -
        pane.clientHeight / 4;
    });
    // Then Biff selects the heading before the first paragraph leaves the pane
    await expect(page.getByText("Hunk 2 of 3")).toBeVisible();
  });

  test("scrolling back to the top restores focus to a short first hunk", async ({ page, biff }) => {
    // Given a short first hunk above a long second hunk
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "README.md": { after: `## Heading\n\n${"second\n".repeat(40)}` } },
    });
    const session = await biff.fakes.agentSessions.create.mutate({ workingCopy: "fixture" });
    await page.goto(`/mobile/${session.id}`);
    await waitForCode(page, 2);
    // And the reviewer navigates to the second hunk
    await page.getByRole("button", { name: "Next hunk" }).tap();
    await page.getByText("Hunk 2 of 2").waitFor();
    // When the reviewer scrolls back to the top
    await page.getByRole("region", { name: "File hunks" }).evaluate((pane) => pane.scrollTo(0, 0));
    // Then the first hunk has focus even though the second still fills most of the screen
    await expect(page.getByText("Hunk 1 of 2")).toBeVisible();
  });
});

/**
 * Wait until every hunk shows its code.
 *
 * The hunks first appear without their code, so they are short enough to all fit in the pane. If a
 * test scrolls at that point, the pane can't move. Biff then gets no scroll event and never selects
 * another hunk.
 */
async function waitForCode(page: Page, hunks: number) {
  await expect(page.getByRole("article").locator("[data-content]")).toHaveCount(hunks);
}
