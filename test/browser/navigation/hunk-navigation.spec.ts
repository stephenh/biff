import type { Page } from "@playwright/test";
import { expect, test, type Biff } from "../support/server";

test.describe("Hunk navigation", () => {
  test.use({ reducedMotion: "reduce" });

  test("opening a hunk selects its first non-blank addition", async ({ page, biff }) => {
    // Given a review whose first hunk starts with blank additions
    await openReview(page, biff);
    // When the initial hunk receives focus
    // Then the first code line is selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("new first");
  });

  test("n selects the next hunk's first non-blank line", async ({ page, biff }) => {
    // Given the first hunk is selected
    await openReview(page, biff);
    // When the reader advances to the next hunk
    await page.keyboard.press("n");

    // Then leading whitespace is skipped
    await expect(page.locator("[data-biff-focused]")).toHaveText("new second");
  });

  test("p selects the preceding hunk's first non-blank line", async ({ page, biff }) => {
    // Given the reader has advanced to the second hunk
    await openReview(page, biff);
    await page.keyboard.press("n");
    await expect(page.locator("[data-biff-focused]")).toHaveText("new second");

    // When the reader returns to the previous hunk
    await page.keyboard.press("p");

    // Then its first code line is selected rather than its leading blanks
    await expect(page.locator("[data-biff-focused]")).toHaveText("new first");
  });

  test("hunk navigation across files skips leading blank lines", async ({ page, biff }) => {
    // Given the reader has reached the last hunk of the first file
    await openReview(page, biff);
    await page.keyboard.press("n");
    await expect(page.locator("[data-biff-focused]")).toHaveText("new second");

    // When the next hunk is in another file
    await page.keyboard.press("n");

    // Then that hunk's first code line is selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("new third");
  });

  test("n skips a file without text hunks", async ({ page, biff }) => {
    // Given a mode-only change between two edited files
    await openModeChange(page, biff);
    // When the reader advances from the first file's only hunk
    await page.keyboard.press("n");
    // Then the third file's hunk is selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("new c");
  });

  test("p skips a file without text hunks", async ({ page, biff }) => {
    // Given the reader has advanced past a mode-only change to the third file
    await openModeChange(page, biff);
    await page.keyboard.press("n");
    await expect(page.locator("[data-biff-focused]")).toHaveText("new c");
    // When the reader goes back a hunk
    await page.keyboard.press("p");
    // Then the first file's hunk is selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("new a");
  });

  test("a file without text hunks opens without a selected line", async ({ page, biff }) => {
    // Given a mode-only change after an edited file
    await openModeChange(page, biff);
    // When the reader opens the mode-only file
    await page.keyboard.press("l");
    await expect(page.getByLabel("Current file")).toHaveText("b.sh");
    await page.locator('.file-stage[aria-busy="false"]').waitFor();
    // Then no line is selected
    await expect(page.locator("[data-biff-focused]")).toHaveCount(0);
  });

  test("a line selected after context hydration completes its own hunk", async ({ page, biff }) => {
    // Given a partial patch with hunks at lines 10 and 30 of a 40-line file
    const before = Array.from({ length: 40 }, (_, line) => `line ${line + 1}\n`).join("");
    const after = before.replace("line 10\n", "changed 10\n").replace("line 30\n", "changed 30\n");
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "long.txt": { before, after } },
    });
    await page.goto("/workspaces/fixture");
    await expect(page.locator("[data-biff-focused]")).toHaveText("changed 10");
    // And the reader moves to the second hunk and expands unmodified lines from full source
    await page.keyboard.press("n");
    await expect(page.locator("[data-biff-focused]")).toHaveText("changed 30");
    await page.keyboard.press("u");
    await expect(page.locator("[data-line]").filter({ hasText: /^line 20$/ })).toBeVisible();
    // And the reader moves up out of the hunk and back down to its first line, over hydrated rows
    await page.keyboard.press("k");
    await expect(page.locator("[data-biff-focused]")).toHaveText("line 29");
    await page.keyboard.press("j");
    await expect(page.locator("[data-biff-focused]")).toHaveText("changed 30");

    // When the reader completes the selected hunk
    await page.keyboard.press("Space");

    // Then the second hunk was completed, so review wraps back to the first
    await expect(page.locator("[data-biff-focused]")).toHaveText("changed 10");
  });
});

/**
 * Open the `modes` working copy: `a.txt` and `c.txt` each change one line, and `b.sh` only becomes
 * executable, so it has no text hunks.
 */
async function openModeChange(page: Page, biff: Biff): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({
    id: "modes",
    files: {
      "a.txt": { before: "old a\n", after: "new a\n" },
      "b.sh": { before: "echo b\n", after: "echo b\n" },
      "c.txt": { before: "old c\n", after: "new c\n" },
    },
    patch: [
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1 @@",
      "-old a",
      "+new a",
      "diff --git a/b.sh b/b.sh",
      "old mode 100644",
      "new mode 100755",
      "diff --git a/c.txt b/c.txt",
      "--- a/c.txt",
      "+++ b/c.txt",
      "@@ -1 +1 @@",
      "-old c",
      "+new c",
      "",
    ].join("\n"),
  });
  await page.goto("/workspaces/modes");
  await expect(page.locator("[data-biff-focused]")).toHaveText("new a");
}

/**
 * Open the `fixture` working copy. Each hunk in its change starts with blank additions.
 *
 * `first.txt` has two hunks, each led by an empty line and a whitespace-only line, and
 * `second.txt` has one hunk led by an empty line.
 */
async function openReview(page: Page, biff: Biff): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Blank line navigation",
    files: {
      "first.txt": { before: "context\n", after: "\n \t\nnew first\ncontext\n\n \t\nnew second\n" },
      "second.txt": { before: "context\n", after: "context\n\nnew third\n" },
    },
  });
  await page.goto("/workspaces/fixture");
  await expect(page.getByLabel("File reviewed", { exact: true })).toBeEnabled();
  await page.locator("[data-biff-focused]").waitFor();
}
