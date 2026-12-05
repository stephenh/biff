import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { localReviewFixture, fakeApi, serveContents } from "../fixtures/fakeApi";

test.describe("Review search", () => {
  let browser: Browser;
  let page: Page;
  test.beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    });
  });
  test.afterAll(async () => {
    await browser.close();
  });
  test.afterEach(async () => {
    await page.close();
  });
  test.beforeEach(async () => {
    page = await browser.newPage({
      baseURL: "http://127.0.0.1:5173",
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });
    const workspace = { id: "fixture", name: "fixture", path: "/fixture" };
    const revision = {
      commit_id: "a".repeat(40),
      change_id: "qwerty",
      description: "Search fixture",
    };
    const patch =
      'diff --git a/first.ts b/first.ts\n--- a/first.ts\n+++ b/first.ts\n@@ -1 +1 @@\n-const before = 1;\n+const useFeature = 2;\ndiff --git a/second.ts b/second.ts\n--- a/second.ts\n+++ b/second.ts\n@@ -1 +1 @@\n-import { oldFeature } from "flags";\n+import { useFeature } from "flags";\n';
    await page.route("**/api/**", (route) => route.fulfill({ json: [] }));
    serveContents(
      await fakeApi(page, {
        "workspaces.review": () => localReviewFixture({ workspace, selected: revision, patch }),
      }),
      (path) =>
        path === "first.ts"
          ? {
              oldFile: { name: path, contents: "const before = 1;\n" },
              newFile: { name: path, contents: "const useFeature = 2;\n" },
            }
          : {
              oldFile: {
                name: path,
                contents: 'import { oldFeature } from "flags";\nconst hiddenSymbol = 3;\n',
              },
              newFile: {
                name: path,
                contents: 'import { useFeature } from "flags";\nconst hiddenSymbol = 3;\n',
              },
            },
    );
    await page.goto("/workspaces/fixture");
    // The SPA installs review shortcuts after loading the review, not when the document first loads.
    await page.locator("[data-biff-focused]").waitFor();
  });

  test("finds symbols across files", async () => {
    // Given a review with a symbol in two files
    // When the find shortcut searches for that symbol
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    // Then both files have a matching snippet
    await expect(page.locator(".search-result")).toHaveCount(2);
  });

  test("reveals a folded import in another file", async () => {
    // Given a symbol in a folded import
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    // When its result is selected
    await page.locator(".search-result").filter({ hasText: "import" }).click();
    // Then the import becomes the selected diff line
    await expect(
      page.getByRole("main", { name: "Diff reading surface" }).locator("[data-biff-focused]"),
    ).toHaveText('import { useFeature } from "flags";');
  });

  test("reveals omitted source context", async () => {
    // Given a symbol outside the patch context
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("hiddenSymbol");
    // When the second file's hidden result is selected
    await page.locator(".search-result").last().click();
    // Then hydration reveals and selects the requested source line
    await expect(
      page.getByRole("main", { name: "Diff reading surface" }).locator("[data-biff-focused]"),
    ).toHaveText("const hiddenSymbol = 3;");
  });

  test("finds files and closes with Escape", async () => {
    // Given a filename search
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("second.ts");
    // When the file is opened and search dismissed
    await page.getByRole("textbox", { name: "Search files and symbols" }).press("Enter");
    await page.keyboard.press("Escape");
    // Then the overlay is closed
    await expect(page.getByRole("dialog", { name: "Find in review" })).toHaveCount(0);
  });

  test("reopening search retains matches for navigation to another file", async () => {
    // Given a search that has already navigated to one match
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

  test("j previews the next match without closing search", async () => {
    // Given keyboard focus on the first result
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

  test("Enter closes search and reopening restores the selected option", async () => {
    // Given the second result selected with the keyboard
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

  test("k previews the preceding match after reopening", async () => {
    // Given a search closed by clicking its second match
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

  test("search navigation retains its selection after clicking help", async () => {
    // Given the second result was selected before focus moved to search help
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

  test("k stops at the first search result", async () => {
    // Given keyboard focus on the first matching line
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    await page.locator(".search-result").first().focus();

    // When the reader moves above the first result
    await page.keyboard.press("k");

    // Then focus stays at the first match instead of wrapping to the last
    await expect(page.locator(".search-result").first()).toBeFocused();
  });

  test("j stops at the last search result", async () => {
    // Given keyboard focus on the last matching line
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("useFeature");
    await page.locator(".search-result").last().focus();

    // When the reader moves past the last result
    await page.keyboard.press("j");

    // Then focus stays at the last match instead of wrapping to the first
    await expect(page.locator(".search-result").last()).toBeFocused();
  });

  test("previews do not rewrite the origin URL", async () => {
    // Given the current file's URL before searching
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

  test("accepting a preview checkpoints the position from before search", async () => {
    // Given the second file is previewed after search opened on the first file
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

  test("search previews do not add browser entries", async () => {
    // Given the browser's history length before searching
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

  test("reopened search captures its origin before automatically previewing", async () => {
    // Given search remembers a result in another file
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
});
