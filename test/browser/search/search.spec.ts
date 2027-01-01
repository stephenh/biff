import type { Page } from "@playwright/test";
import { expect, test, type Biff } from "../support/server";

test.describe("Review search", () => {
  test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

  test("finds symbols across files", async ({ page, biff }) => {
    // Given a review with a symbol in two files
    await openReview(page, biff);
    // When the find shortcut searches for that symbol
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    // Then both files have a matching snippet
    await expect(page.locator(".search-result")).toHaveCount(2);
  });

  test("reveals a folded import in another file", async ({ page, biff }) => {
    // Given a symbol in a folded import
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    // When its result is selected
    await page.locator(".search-result").filter({ hasText: "import" }).click();
    // Then the import becomes the selected diff line
    await expect(
      page.getByRole("main", { name: "Diff reading surface" }).locator("[data-biff-focused]"),
    ).toHaveText('import { useFeature } from "flags";');
  });

  test("reveals omitted source context", async ({ page, biff }) => {
    // Given a symbol outside the patch context
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("hiddenSymbol");
    // When the second file's hidden result is selected
    await page.locator(".search-result").last().click();
    // Then hydration reveals and selects the requested source line
    await expect(
      page.getByRole("main", { name: "Diff reading surface" }).locator("[data-biff-focused]"),
    ).toHaveText("const hiddenSymbol = 3;");
  });

  test("finds files and closes with Escape", async ({ page, biff }) => {
    // Given a filename search
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("second.ts");
    // When the file is opened and search dismissed
    await page.getByRole("textbox", { name: "Search files and symbols" }).press("Enter");
    await page.keyboard.press("Escape");
    // Then the overlay is closed
    await expect(page.getByRole("dialog", { name: "Find in review" })).toHaveCount(0);
  });

  test("reopening search retains matches for navigation to another file", async ({
    page,
    biff,
  }) => {
    // Given a search that has already navigated to one match
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    await page.locator(".search-result").first().click();
    await page.keyboard.press("Escape");

    // When search reopens and the other match is selected without retyping
    await page.keyboard.press("Control+f");
    await page.locator(".search-result").filter({ hasText: "import" }).click();

    // Then the other file's matching line is selected
    await expect(
      page.getByRole("main", { name: "Diff reading surface" }).locator("[data-biff-focused]"),
    ).toHaveText('import { useFeature } from "flags";');
  });

  test("j previews the next match without closing search", async ({ page, biff }) => {
    // Given keyboard focus on the first result
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    await page.keyboard.press("ArrowDown");

    // When the next result is selected with j
    await page.keyboard.press("j");

    // Then its source line is selected in the main view
    await expect(
      page.getByRole("main", { name: "Diff reading surface" }).locator("[data-biff-focused]"),
    ).toHaveText('import { useFeature } from "flags";');
  });

  test("Enter closes search and reopening restores the selected option", async ({ page, biff }) => {
    // Given the second result selected with the keyboard
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("j");

    // When the selection is accepted and search reopened
    await page.keyboard.press("Enter");
    await page.getByRole("dialog", { name: "Find in review" }).waitFor({ state: "detached" });
    await page.keyboard.press("Control+f");

    // Then keyboard focus returns to the same result
    await expect(page.locator(".search-result").filter({ hasText: "import" })).toBeFocused();
  });

  test("k previews the preceding match after reopening", async ({ page, biff }) => {
    // Given a search closed by clicking its second match
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    await page.locator(".search-result").filter({ hasText: "import" }).click();
    await page.getByRole("dialog", { name: "Find in review" }).waitFor({ state: "detached" });

    // When search reopens and k selects the preceding match
    await page.keyboard.press("Control+f");
    await page.locator(".search-result").filter({ hasText: "import" }).waitFor();
    await page.keyboard.press("k");

    // Then the first file's match is selected in the main view
    await expect(
      page.getByRole("main", { name: "Diff reading surface" }).locator("[data-biff-focused]"),
    ).toHaveText("const useFeature = 2;");
  });

  test("search navigation retains its selection after clicking help", async ({ page, biff }) => {
    // Given the second result was selected before focus moved to search help
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("j");
    await page
      .getByRole("dialog", { name: "Find in review", exact: true })
      .getByRole("button", { name: "Keyboard shortcuts", exact: true })
      .click();

    // When the reader moves to the preceding result
    await page.keyboard.press("k");

    // Then the first result takes focus rather than restarting navigation at the last result
    await expect(page.locator(".search-result").first()).toBeFocused();
  });

  test("k stops at the first search result", async ({ page, biff }) => {
    // Given keyboard focus on the first matching line
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    await page.locator(".search-result").first().focus();

    // When the reader moves above the first result
    await page.keyboard.press("k");

    // Then focus stays at the first match instead of wrapping to the last
    await expect(page.locator(".search-result").first()).toBeFocused();
  });

  test("j stops at the last search result", async ({ page, biff }) => {
    // Given keyboard focus on the last matching line
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    await page.locator(".search-result").last().focus();

    // When the reader moves past the last result
    await page.keyboard.press("j");

    // Then focus stays at the last match instead of wrapping to the first
    await expect(page.locator(".search-result").last()).toBeFocused();
  });

  test("previews do not rewrite the origin URL", async ({ page, biff }) => {
    // Given the current file's URL before searching
    await openReview(page, biff);
    const origin = page.url();
    // When a result in another file is previewed but not accepted
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("j");
    await page
      .getByRole("main", { name: "Diff reading surface" })
      .locator("[data-biff-focused]")
      .filter({ hasText: "import" })
      .waitFor();
    // Then the original browser entry is unchanged
    await expect(page).toHaveURL(origin);
  });

  test("accepting a preview checkpoints the position from before search", async ({
    page,
    biff,
  }) => {
    // Given the second file is previewed after search opened on the first file
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("j");
    // When that preview is accepted and the reader goes back
    await page.keyboard.press("Enter");
    await page.getByRole("dialog", { name: "Find in review" }).waitFor({ state: "detached" });
    await page.keyboard.press("ArrowLeft");
    // Then Back restores the pre-search file and line, not the last preview
    await expect(
      page.getByRole("main", { name: "Diff reading surface" }).locator("[data-biff-focused]"),
    ).toHaveText("const useFeature = 2;");
  });

  test("search previews do not add browser entries", async ({ page, biff }) => {
    // Given the browser's history length before searching
    await openReview(page, biff);
    const length = await page.evaluate(() => history.length);
    // When the reader previews results in both directions
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("j");
    await page.keyboard.press("k");
    // Then previews have not added any history entries
    expect(await page.evaluate(() => history.length)).toEqual(length);
  });

  test("reopened search captures its origin before automatically previewing", async ({
    page,
    biff,
  }) => {
    // Given search remembers a result in another file
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    await page.locator(".search-result").last().click();
    await page.getByRole("dialog", { name: "Find in review" }).waitFor({ state: "detached" });
    // And the reader returns to the first file
    await page.keyboard.press("ArrowLeft");
    await page
      .getByRole("main", { name: "Diff reading surface" })
      .locator("[data-biff-focused]")
      .filter({ hasText: "const useFeature" })
      .waitFor();
    // When reopening search previews and accepts its remembered result
    await page.keyboard.press("Control+f");
    await page.locator(".search-result").last().focus();
    await page.keyboard.press("Enter");
    await page.getByRole("dialog", { name: "Find in review" }).waitFor({ state: "detached" });
    await page.keyboard.press("ArrowLeft");
    // Then Back returns to the actual origin, not the automatic preview
    await expect(
      page.getByRole("main", { name: "Diff reading surface" }).locator("[data-biff-focused]"),
    ).toHaveText("const useFeature = 2;");
  });

  test("marks added and removed lines in their line numbers", async ({ page, biff }) => {
    // Given a review where first.ts adds useFeature and second.ts swaps oldFeature for useFeature
    await openReview(page, biff);
    // When the search matches both features
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("Feature");
    // Then added lines show a plus and the removed line shows a minus
    await expect(page.locator(".search-line-number")).toHaveText(["+1", "−1", "+1"]);
  });

  test("lists at most 500 matching lines", async ({ page, biff }) => {
    // Given four new files that each have 150 matching lines
    await openNewFiles(page, biff, ["a.ts", "b.ts", "c.ts", "d.ts"], 150);
    // When the reader searches for the text on those lines
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("item");
    // Then the last file lists only the 50 lines that the first three left room for
    await expect(
      page.locator(".search-results details").last().locator(".search-result"),
    ).toHaveCount(50);
  });

  test("counts the matching lines that it doesn't list", async ({ page, biff }) => {
    // Given four new files that each have 150 matching lines
    await openNewFiles(page, biff, ["a.ts", "b.ts", "c.ts", "d.ts"], 150);
    // When the reader searches for the text on those lines
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("item");
    // Then the summary counts all 600 lines
    await expect(page.locator(".search-summary").first()).toHaveText(
      "600 matching lines in 4 files",
    );
  });

  test("lists a loaded file's matches while another file still loads", async ({ page, biff }) => {
    // Given a review whose first file never finishes loading
    await page.route("**/api/trpc/workingCopies.contents*", async (route) => {
      if (route.request().postData()?.includes("first.ts")) return;
      await route.continue();
    });
    await openReview(page, biff);
    // When the reader searches for a line outside the second file's diff
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("hiddenSymbol");
    // Then the search lists it
    await expect(page.locator(".search-result")).toHaveCount(1);
  });
});

/**
 * Open the `fixture` working copy, where `useFeature` appears in both files.
 *
 * The diff has no context lines, so `second.ts` line 2, `const hiddenSymbol = 3;`, is outside it.
 */
async function openReview(page: Page, biff: Biff): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Search fixture",
    files: {
      "first.ts": { before: "const before = 1;\n", after: "const useFeature = 2;\n" },
      "second.ts": {
        before: 'import { oldFeature } from "flags";\nconst hiddenSymbol = 3;\n',
        after: 'import { useFeature } from "flags";\nconst hiddenSymbol = 3;\n',
      },
    },
    patch:
      'diff --git a/first.ts b/first.ts\n--- a/first.ts\n+++ b/first.ts\n@@ -1 +1 @@\n-const before = 1;\n+const useFeature = 2;\ndiff --git a/second.ts b/second.ts\n--- a/second.ts\n+++ b/second.ts\n@@ -1 +1 @@\n-import { oldFeature } from "flags";\n+import { useFeature } from "flags";\n',
  });
  await page.goto("/workspaces/fixture");
  // The SPA installs review shortcuts after loading the review, not when the document first loads.
  await page.locator("[data-biff-focused]").waitFor();
}

/** Open a working copy that adds each of `paths`, with `count` lines such as `const item1 = 1;`. */
async function openNewFiles(page: Page, biff: Biff, paths: string[], count: number): Promise<void> {
  const lines = Array.from({ length: count }, (_, index) => `const item${index} = ${index};\n`);
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Search fixture",
    files: Object.fromEntries(paths.map((path) => [path, { before: "", after: lines.join("") }])),
    patch: paths
      .map(
        (path) =>
          `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${count} @@\n${lines.map((line) => `+${line}`).join("")}`,
      )
      .join(""),
  });
  await page.goto("/workspaces/fixture");
  await page.locator("[data-biff-focused]").waitFor();
}
