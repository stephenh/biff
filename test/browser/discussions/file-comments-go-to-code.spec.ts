import { expect, test } from "../support/server";
import {
  openReview,
  createReview,
  openPage,
  approveHunk,
  twoHunks,
  twentyLines,
  focusOrphanedThread,
} from "../support/fileComments";

test.describe("File comments", () => {
  test.use({ reducedMotion: "reduce" });

  test("g jumps from a comment to its file", async ({ page, biff }) => {
    // Given another file's thread selected in the review-wide list
    await openReview(page, biff);
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When the reader goes to its code
    await page.keyboard.press("g");

    // Then that file becomes the active reading surface
    await expect(page.getByLabel("Current file")).toHaveText("other.ts");
  });

  test("g returns keyboard focus to the code", async ({ page, biff }) => {
    // Given a current thread selected in file comments
    await openReview(page, biff);
    await page.keyboard.press("Shift+C");

    // When the reader goes to its code
    await page.keyboard.press("g");

    // Then the diff has keyboard focus outside the modal
    await expect(page.getByRole("main", { name: "Diff reading surface" })).toBeFocused();
  });

  test("g focuses an already-reviewed later hunk in another file", async ({ page, biff }) => {
    // Given a comment on the reviewed second hunk of another file
    const file = {
      before: twoHunks("old first", "old target"),
      after: twoHunks("new first", "new target"),
    };
    await createReview(biff, {
      files: { "src/example.ts": file, "src/other.ts": file },
      comments: { other: { line: 25 } },
    });
    await approveHunk(biff, 25, "src/other.ts");
    await openPage(page);
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When jumping across files to the comment
    await page.keyboard.press("g");

    // Then the comment's line is focused rather than the first hunk
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "25");
  });

  test("g goes to the closest hunk for a comment outside the patch context", async ({
    page,
    biff,
  }) => {
    // Given a current comment between distant hunks, which cover lines 1–4 and 27–30
    const before = Array.from({ length: 30 }, (_, index) => `const line${index + 1} = 0;\n`).join(
      "",
    );
    await openReview(page, biff, {
      files: {
        "src/example.ts": {
          before,
          after: before.replace("line1 = 0", "line1 = 1").replace("line30 = 0", "line30 = 1"),
        },
      },
      comments: { current: { line: 12 } },
    });
    await page.keyboard.press("Shift+C");
    await page.locator(".file-comment-thread").filter({ hasText: "Current discussion" }).focus();

    // When jumping to its code
    await page.keyboard.press("g");

    // Then the server treats a line outside the diff as outdated, so the closest hunk line is focused
    await expect(page.locator("[data-biff-focused]")).toHaveText("const line4 = 0;");
  });

  test("a deferred import render cannot undo a comment jump into a hydrated file", async ({
    page,
    biff,
  }) => {
    // Given a file with folded imports, a first unreviewed hunk, and a later reviewed comment
    const before =
      [
        "import {",
        "  useState,",
        '} from "react";',
        ...Array.from({ length: 107 }, (_, index) => `const line${index + 4} = 0;`),
      ].join("\n") + "\n";
    await createReview(biff, {
      files: {
        "src/example.ts": {
          before,
          after: before
            .replace("useState,", "useMemo,")
            .replace("line78 = 0", "line78 = 1")
            .replace("line90 = 0", "line90 = 1"),
        },
        "src/other.ts": { before: "old value\n", after: "new value\n" },
      },
      comments: { current: { line: 90 } },
    });
    await approveHunk(biff, 90);
    // A fresh visit, not a reload: reloading restores the reading position that jump history keeps in the URL.
    await page.goto("/pr/example/repo/1");
    await page.locator('[data-biff-focused][data-line="78"]').waitFor();
    // And the reader navigates away before selecting the original file's comment
    await page.keyboard.press("l");
    await expect(page.getByLabel("Current file")).toHaveText("other.ts");
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Current discussion" }).focus();

    // When jumping back to the comment after full source has been cached
    await page.keyboard.press("g");

    // Then post-render work preserves the requested reviewed line
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "90");
  });

  test("g jumps from an outdated comment to the closest hunk in another file", async ({
    page,
    biff,
  }) => {
    // Given an outdated comment between the current hunks of another file
    const file = {
      before: twoHunks("old first", "old target"),
      after: twoHunks("new first", "new target"),
    };
    await openReview(page, biff, {
      files: { "src/example.ts": file, "src/other.ts": file },
      comments: { other: { originalLine: 18 } },
    });
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When the reader goes to its code
    await page.keyboard.press("g");

    // Then the closest current hunk is focused in that file, at line 22 where its context starts
    await expect(
      page.getByRole("main", { name: "Diff reading surface" }).locator("[data-biff-focused]"),
    ).toHaveText("line 22");
  });

  test("Go to code follows an outdated comment's renamed file", async ({ page, biff }) => {
    // Given an outdated comment recorded under the file's previous name
    await openReview(page, biff, {
      files: {
        "src/example.ts": { before: "old value\n", after: "new value\n" },
        "src/old-other.ts": { before: twentyLines("old renamed") },
        "src/other.ts": { after: twentyLines("new renamed") },
      },
      patch:
        "diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old value\n+new value\n" +
        "diff --git a/src/old-other.ts b/src/other.ts\nsimilarity index 50%\nrename from src/old-other.ts\nrename to src/other.ts\n--- a/src/old-other.ts\n+++ b/src/other.ts\n@@ -20 +20 @@\n-old renamed\n+new renamed\n",
      comments: { other: { path: "src/old-other.ts", originalLine: 100 } },
    });
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When the button is used for a coordinate beyond the current file's end
    await page.getByRole("button", { name: "Go to code", exact: true }).click();

    // Then navigation reaches the renamed file's closest line
    await expect(page.locator("[data-biff-focused]")).toHaveText("new renamed");
  });

  test("g from an outdated thread preserves its reply draft", async ({ page, biff }) => {
    // Given an outdated thread open with an unsent reply
    await openReview(page, biff);
    await page.keyboard.press("Shift+C");
    await focusOrphanedThread(page);
    await page.keyboard.press("Enter");
    await page
      .getByRole("combobox", { name: "Thread reply", exact: true })
      .fill("Keep this while checking the code");
    // And keyboard focus is outside the reply field
    await page.getByRole("button", { name: "Back to file comments", exact: true }).focus();

    // When the reader goes to code and reopens the same thread
    await page.keyboard.press("g");
    await page.getByRole("main", { name: "Diff reading surface" }).waitFor({ state: "visible" });
    await page.getByRole("button", { name: /^File comments \(/ }).click();

    // Then its original draft remains in the embedded thread
    await expect(page.getByRole("combobox", { name: "Thread reply", exact: true })).toHaveValue(
      "Keep this while checking the code",
    );
  });

  test("g stays in comments when an outdated file is absent from the review", async ({
    page,
    biff,
  }) => {
    // Given an outdated discussion whose file disappeared
    await openReview(page, biff);
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page
      .locator(".file-comment-thread")
      .filter({ hasText: "Discussion on a missing file" })
      .focus();

    // When the reader tries to go to its code
    await page.keyboard.press("g");

    // Then the reader stays in the comments modal
    await expect(page.getByRole("dialog", { name: "Review comments", exact: true })).toBeVisible();
  });

  test("g opens an outdated comment's file even without text hunks", async ({ page, biff }) => {
    // Given an outdated comment on a file now showing only a mode change
    await openReview(page, biff, {
      files: {
        "src/example.ts": { before: "old value\n", after: "new value\n" },
        "src/other.ts": { before: "same\n", after: "same\n" },
      },
      patch:
        "diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old value\n+new value\n" +
        "diff --git a/src/other.ts b/src/other.ts\nold mode 100644\nnew mode 100755\n",
      comments: { other: { originalLine: 50 } },
    });
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();

    // When going to its code
    await page.keyboard.press("g");

    // Then the file still opens without requiring a line target
    await expect(page.getByLabel("Current file")).toHaveText("other.ts");
  });

  test("g reveals the nearest deletion for an outdated old-side comment", async ({
    page,
    biff,
  }) => {
    // Given an outdated old-side comment beyond the current deletion block
    const middle = Array.from({ length: 8 }, (_, index) => `line ${index + 2}\n`).join("");
    await openReview(page, biff, {
      files: {
        "src/example.ts": {
          before: `old start\n${middle}old first\nold last\n`,
          after: `new start\n${middle}new value\n`,
        },
      },
      comments: { orphaned: { side: "LEFT", originalLine: 100 } },
    });
    await page.keyboard.press("Shift+C");
    await focusOrphanedThread(page);

    // When going to its code
    await page.keyboard.press("g");

    // Then the closest deletion is revealed and focused
    await expect(page.locator("[data-biff-focused]")).toHaveText("old last");
  });

  test("review-wide comments retain best-effort navigation for outdated lines", async ({
    page,
    biff,
  }) => {
    // Given an outdated comment between two current hunks
    await createReview(biff, {
      files: {
        "src/example.ts": {
          before: twoHunks("old first", "old target"),
          after: twoHunks("new first", "new target"),
        },
      },
      comments: { orphaned: { originalLine: 18 } },
    });
    // And the review-wide modal is open rather than the viewer's file modal
    await page.goto("/pr/example/repo/1?comments=unread");
    await focusOrphanedThread(page);

    // When the reader goes to its code through the review owner
    await page.keyboard.press("g");

    // Then the viewer receives an approximate target, line 22 where the closest hunk starts
    await expect(page.locator("[data-biff-focused]")).toHaveText("line 22");
  });

  test("Left returns from a comment-to-code jump to the exact reading side", async ({
    page,
    biff,
  }) => {
    // Given an old-side reading coordinate before opening comments
    await openReview(page, biff);
    await page.keyboard.press("d");
    await page.locator("[data-content] > [data-line]").filter({ hasText: "old value" }).click();
    await page.locator("[data-biff-focused]").filter({ hasText: "old value" }).waitFor();
    // And another file's comment is selected
    await page.keyboard.press("Shift+C");
    await page.getByRole("button", { name: /^Entire review/ }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "Other file discussion" }).focus();
    // When the reader jumps to its code and goes back
    await page.keyboard.press("g");
    await page.getByLabel("Current file").filter({ hasText: "other.ts" }).waitFor();
    await page.keyboard.press("ArrowLeft");
    // Then the original deletion is revealed and selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("old value");
  });
});
