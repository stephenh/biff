import { readFile } from "node:fs/promises";
import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { localReviewFixture, fakeApi } from "./fixtures/fakeApi";

test.describe("File navigation", () => {
  let browser: Browser;
  let page: Page;

  test.beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    });
  });
  test.beforeEach(async () => {
    page = await browser.newPage({
      baseURL: "http://127.0.0.1:5173",
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });
    const patch = await readFile(new URL("../../fixtures/demo.diff", import.meta.url), "utf8");
    const workspace = { id: "fixture", name: "fixture", path: "/fixture" };
    const revision = {
      commit_id: "a".repeat(40),
      change_id: "qwerty",
      description: "Navigation fixture",
    };
    await page.route("**/api/**", (route) => route.fulfill({ json: [] }));
    await fakeApi(page, {
      "workspaces.review": () => localReviewFixture({ workspace, selected: revision, patch }),
    });
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
  });
  test.afterEach(async () => {
    await page.close();
  });
  test.afterAll(async () => {
    await browser.close();
  });

  test("neighboring files are shown as basenames", async () => {
    // Given the first file in the rail
    // When its neighboring file is clicked
    await page.getByRole("button", { name: "Open schema/review.graphql", exact: true }).click();

    // Then the rail shows only the basenames of the previous and next files
    await expect(page.locator("button.file-neighbor")).toHaveText(["reviews.ts", "settings.json"]);
  });

  test("the active filename is geometrically centered in the rail", async () => {
    // Given a review with more than one file
    // When the reader opens its middle file
    await page.keyboard.press("l");
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
    const rail = await page.locator(".file-rail").boundingBox();
    const current = await page.locator(".current-file").boundingBox();

    // Then the current tile is centered independently of its neighbors' text widths
    expect(Math.abs(current!.x + current!.width / 2 - rail!.x - rail!.width / 2)).toBeLessThan(1);
  });

  test("moving forward slides the incoming code in from the right", async () => {
    // Given normal animation preferences
    await page.emulateMedia({ reducedMotion: "no-preference" });

    // When the reader advances a file and inspects the middle of the transition
    await page.keyboard.press("l");
    await pauseSlide(page);

    // Then the incoming pane is moving leftwards from a positive horizontal offset
    expect(await incomingOffset(page)).toBeGreaterThan(0);
    await expect(page.locator("[data-file-snapshot]")).toHaveCount(0);
  });

  test("moving backward slides the incoming code in from the left", async () => {
    // Given the second file with animations enabled
    await page.keyboard.press("l");
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
    await page.locator("[data-line]").filter({ hasText: "status: ReviewStatus!" }).waitFor();
    // And subsequent file changes should animate
    await page.emulateMedia({ reducedMotion: "no-preference" });

    // When the reader moves back a file
    await page.keyboard.press("h");
    await pauseSlide(page);

    // Then the incoming pane is moving rightwards from a negative horizontal offset
    expect(await incomingOffset(page)).toBeLessThan(0);
  });

  test("reduced motion changes files without an outgoing snapshot", async () => {
    // Given the browser requests reduced motion
    // When the reader opens the next file
    await page.keyboard.press("l");
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");

    // Then no animated copy of the previous diff is retained
    await expect(page.locator("[data-file-snapshot]")).toHaveCount(0);
  });

  test("rapidly reversing direction leaves the final file interactive", async () => {
    // Given normal animations
    await page.emulateMedia({ reducedMotion: "no-preference" });

    // When navigation interrupts an unfinished slide and reverses direction
    await page.keyboard.press("l");
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
    await page.keyboard.press("l");
    await page.keyboard.press("h");
    await page.locator("[data-file-snapshot]").waitFor({ state: "detached" });

    // Then the final file remains selected and its code can receive line navigation
    await page.keyboard.press("j");
    await expect(page.locator("[data-biff-focused]")).toHaveText("isDraft: Boolean!");
  });

  test("the current filename does not repeat its directory path", async () => {
    // Given the first file has a directory in its repository path
    // When the rail renders its selected label
    const label = page.getByLabel("Current file");

    // Then the visible label contains only its basename
    await expect(label).toHaveJSProperty("innerText", "reviews.ts");
  });

  test("source and companion files share the same left edge", async () => {
    // Given two source/test pairs followed by another source file
    const names = ["src/Foo.ts", "src/Foo.test.ts", "src/Bar.ts", "src/Bar.test.ts", "src/Baz.ts"];
    const patch = names
      .map(
        (name) =>
          `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-const before = 1;\n+const after = 2;\n`,
      )
      .join("");
    const workspace = { id: "fixture", name: "fixture", path: "/fixture" };
    const revision = {
      commit_id: "a".repeat(40),
      change_id: "qwerty",
      description: "Companion fixture",
    };
    // And the API supplies those files in one review
    await page.route("**/api/**", (route) => route.fulfill({ json: [] }));
    await fakeApi(page, {
      "workspaces.review": () => localReviewFixture({ workspace, selected: revision, patch }),
    });

    // When the file picker opens
    await page.reload();
    await page.getByLabel("Current file").waitFor();
    await page.keyboard.press("Control+p");
    await page.getByRole("dialog", { name: "Go to file", exact: true }).waitFor();
    const indents = await page.locator(".file-picker-name").evaluateAll((labels) => {
      const origin = labels[0].getBoundingClientRect().x;
      return labels.map((label) => label.getBoundingClientRect().x - origin);
    });

    // Then every filename starts at the same left edge without a reserved status column
    expect(indents).toEqual([0, 0, 0, 0, 0]);
  });

  test("a relocated line is blue only at its new location", async () => {
    // Given a long line moved past two unchanged lines with different indentation
    const patch =
      "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1,3 +1,3 @@\n-const movedValue = 123;\n const firstContext = 1;\n const secondContext = 2;\n+  const movedValue = 123;\n";
    const workspace = { id: "fixture", name: "fixture", path: "/fixture" };
    const revision = {
      commit_id: "a".repeat(40),
      change_id: "qwerty",
      description: "Moved line fixture",
    };
    // And the API supplies that diff
    await page.route("**/api/**", (route) => route.fulfill({ json: [] }));
    await fakeApi(page, {
      "workspaces.review": () => localReviewFixture({ workspace, selected: revision, patch }),
    });

    // When the diff opens with deleted lines expanded
    await page.reload();
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByLabel("Collapse deleted lines").uncheck();
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () =>
        document
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelectorAll("[data-content] > [data-biff-moved]").length === 1,
    );
    const locations = await page
      .locator("[data-content] > [data-biff-moved]")
      .evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.lineType));

    // Then only the addition receives moved-line styling and the deletion retains its red styling
    expect(locations).toEqual(["change-addition"]);
  });

  test("Ctrl+P finds a file by its repository path", async () => {
    // Given the first file in the review
    // When the reader searches a path and accepts the match
    await page.keyboard.press("Control+p");
    await page.getByRole("combobox", { name: "Search files", exact: true }).fill("SCHEMA/review");
    await page.keyboard.press("Enter");

    // Then the matching file opens
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
  });

  test("arrow keys choose a file without invoking review navigation", async () => {
    // Given the file picker opened with the current file selected
    await page.keyboard.press("Control+p");
    await page.getByRole("dialog", { name: "Go to file", exact: true }).waitFor();

    // When the reader moves down twice and accepts
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");

    // Then the third file opens
    await expect(page.getByLabel("Current file")).toHaveText("settings.json");
  });

  test("Escape dismisses the file picker without changing files", async () => {
    // Given a different file highlighted in the picker
    await page.keyboard.press("Control+p");
    await page.getByRole("combobox", { name: "Search files", exact: true }).fill("settings");

    // When the reader cancels
    await page.keyboard.press("Escape");

    // Then the reading position remains in the original file
    await expect(page.getByLabel("Current file")).toHaveText("reviews.ts");
  });

  test("the file picker supports mouse selection", async () => {
    // Given the file picker opened by its shortcut
    await page.keyboard.press("Control+p");

    // When a file result is clicked
    await page.getByRole("option", { name: "settings.json settings.json" }).click();

    // Then that file becomes the active reading surface
    await expect(page.getByLabel("Current file")).toHaveText("settings.json");
  });

  test("clicking the current filename copies its repository-relative path", async () => {
    // Given clipboard access for the review
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

    // When the current filename is clicked
    await page.getByRole("button", { name: "Copy path src/reviews.ts", exact: true }).click();

    // Then the clipboard contains the full path rather than only the visible basename
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe("src/reviews.ts");
  });

  test("k stops at the first file picker result", async () => {
    // Given the first file is selected and focus is outside the search field
    await page.keyboard.press("Control+p");
    await page
      .getByRole("dialog", { name: "Go to file", exact: true })
      .getByRole("button", { name: "Keyboard shortcuts", exact: true })
      .focus();

    // When the reader moves above the first result
    await page.keyboard.press("k");

    // Then selection stays at the first file instead of wrapping to the last
    await expect(
      page.getByRole("listbox", { name: "Files in this review" }).getByRole("option").first(),
    ).toHaveAttribute("aria-selected", "true");
  });

  test("j stops at the last file picker result", async () => {
    // Given the last file is selected and focus is outside the search field
    await page.keyboard.press("Control+p");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page
      .getByRole("dialog", { name: "Go to file", exact: true })
      .getByRole("button", { name: "Keyboard shortcuts", exact: true })
      .focus();

    // When the reader moves past the last result
    await page.keyboard.press("j");

    // Then selection stays at the last file instead of wrapping to the first
    await expect(
      page.getByRole("listbox", { name: "Files in this review" }).getByRole("option").last(),
    ).toHaveAttribute("aria-selected", "true");
  });

  test("y yanks the current line without diff decorations", async () => {
    // Given clipboard access and the first changed line selected
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    // When the reader yanks the line
    await page.keyboard.press("y");
    // Then only its source text reaches the clipboard
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe("const PAGE_SIZE = 50;");
  });

  test("y trims indentation on a clicked line", async () => {
    // Given clipboard access and an indented source line selected by mouse
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page
      .locator("[data-line]")
      .filter({ hasText: '.filter((review) => review.status === "pending" && !review.isDraft)' })
      .click();
    // When the reader yanks the selected line
    await page.keyboard.press("y");
    // Then the source indentation is removed without changing spaces within the line
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('.filter((review) => review.status === "pending" && !review.isDraft)');
  });

  test("y yanks a selected deleted line", async () => {
    // Given clipboard access and nearby deleted lines revealed
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.keyboard.press("d");
    await page.locator("[data-line]").filter({ hasText: "const PAGE_SIZE = 20;" }).click();
    // When the reader yanks the old line
    await page.keyboard.press("y");
    // Then the old source is copied without the deletion marker
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe("const PAGE_SIZE = 20;");
  });

  test("y can copy an empty line", async () => {
    // Given clipboard access and the blank line after the first change selected
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate(() => navigator.clipboard.writeText("previous clipboard"));
    await page.keyboard.press("j");
    // When the reader yanks the blank line
    await page.keyboard.press("y");
    // Then the clipboard is cleared rather than retaining its old contents
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("");
  });

  test("the copied notice quietly disappears", async () => {
    // Given clipboard access and a controlled notice timer
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.clock.install();
    // When a yank succeeds and its brief feedback expires
    await page.keyboard.press("y");
    await page.locator(".clipboard-notice").waitFor();
    await page.clock.runFor(1500);
    // Then no stale copied notice remains, even with reduced motion
    await expect(page.locator(".clipboard-notice")).toHaveCount(0);
  });

  test("typing y in file search does not yank", async () => {
    // Given clipboard access and a search input owning focus
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate(() => navigator.clipboard.writeText("keep clipboard"));
    await page.keyboard.press("/");
    // When the reader types y
    await page.keyboard.press("y");
    // Then their clipboard is untouched
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe("keep clipboard");
  });

  test("a blocked clipboard reports a recoverable error", async () => {
    // Given the browser refuses clipboard writes
    await page.route("**/workspaces/**", async (route) => {
      if (!route.request().isNavigationRequest()) return route.fallback();
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: { ...response.headers(), "Permissions-Policy": "clipboard-write=()" },
      });
    });
    await page.reload();
    await page.locator("[data-biff-focused]").waitFor();
    // When the reader tries to yank
    await page.keyboard.press("y");
    // Then the error explains how to retry instead of claiming success
    await expect(page.getByRole("alert")).toHaveText(
      "Could not copy line. Check clipboard permissions and press y to retry.×",
    );
  });

  test("y trims leading and trailing spaces and tabs", async () => {
    // Given clipboard access
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    // And a source line with surrounding whitespace and meaningful internal spacing
    const patch =
      'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-const before = 1;\n+ \tconst after = "two  spaces";\t \n';
    const workspace = { id: "fixture", name: "fixture", path: "/fixture" };
    const revision = {
      commit_id: "a".repeat(40),
      change_id: "qwerty",
      description: "Whitespace fixture",
    };
    await page.route("**/api/**", (route) => route.fulfill({ json: [] }));
    await fakeApi(page, {
      "workspaces.review": () => localReviewFixture({ workspace, selected: revision, patch }),
    });
    await page.reload();
    await page.locator("[data-biff-focused]").waitFor();
    // When the reader yanks the line
    await page.keyboard.press("y");
    // Then only surrounding whitespace is removed
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('const after = "two  spaces";');
  });

  test("reading keys leave the URL unchanged", async () => {
    // Given a checkpoint before ordinary reading
    const url = page.url();
    // When the reader moves by lines and changes
    await page.keyboard.press("j");
    await page.keyboard.press("k");
    await page.keyboard.press("n");
    // Then reading within the file does not rewrite the URL
    await expect(page).toHaveURL(url);
  });

  test("reading and scrolling do not add history entries", async () => {
    // Given the browser's history length before ordinary reading
    const length = await page.evaluate(() => history.length);
    // When the reader moves lines, changes, and the scroll position
    await page.keyboard.press("j");
    await page.keyboard.press("k");
    await page.keyboard.press("n");
    await page.getByRole("main", { name: "Diff reading surface" }).evaluate((element) => {
      element.scrollTop += 200;
    });
    // Then no cursor or scroll action has added a history entry
    expect(await page.evaluate(() => history.length)).toEqual(length);
  });

  test("accepted file choices can be traversed with Left and Right", async () => {
    // Given an accepted file-picker choice
    await page.keyboard.press("Control+p");
    await page.getByRole("combobox", { name: "Search files", exact: true }).fill("SCHEMA/review");
    await page.keyboard.press("Enter");
    await page.getByLabel("Current file").filter({ hasText: "review.graphql" }).waitFor();
    // When the reader goes back and forward
    await page.keyboard.press("ArrowLeft");
    await page.getByLabel("Current file").filter({ hasText: "reviews.ts" }).waitFor();
    await page.keyboard.press("ArrowRight");
    // Then the chosen file is revisited rather than advancing to the next file
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
  });

  test("arrow keys in a dialog keep their native behavior", async () => {
    // Given a previous file available in browser history
    await page.keyboard.press("l");
    await page.getByLabel("Current file").filter({ hasText: "review.graphql" }).waitFor();
    // And the file picker owns focus
    await page.keyboard.press("Control+p");
    const url = page.url();
    // When Left and Right are pressed inside the picker
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowRight");
    // Then the review does not traverse browser history
    await expect(page).toHaveURL(url);
  });

  test("history survives leaving the review through SPA navigation", async () => {
    // Given a selected reading coordinate
    await page.keyboard.press("j");
    const text = await page.locator("[data-biff-focused]").textContent();
    // When the reader leaves for Working Copies and traverses back
    await page.keyboard.press("g");
    await page.keyboard.press("w");
    await page.waitForURL("**/workspaces");
    await page.keyboard.press("ArrowLeft");
    // Then the same browser entry restores its last reading coordinate
    await expect(page.locator("[data-biff-focused]")).toHaveText(text!);
  });

  test("a non-dialog text input keeps horizontal cursor movement", async () => {
    // Given browser history and an ordinary in-file search input
    await page.keyboard.press("l");
    await page.getByLabel("Current file").filter({ hasText: "review.graphql" }).waitFor();
    await page.keyboard.press("/");
    const input = page.getByRole("textbox", { name: "Search current file" });
    await input.fill("Review");
    // When the reader moves the input caret to the left
    await input.press("ArrowLeft");
    // Then native caret movement wins over browser-history navigation
    await expect(input).toHaveJSProperty("selectionStart", 5);
  });
});

/** Freeze the incoming pane halfway through its real browser animation. */
async function pauseSlide(page: Page) {
  await page.waitForFunction(() => {
    const stage = document.querySelector(".file-stage")!;
    const animations = stage.getAnimations({ subtree: true });
    if (!animations.length) return false;
    for (const animation of animations) {
      animation.pause();
      animation.currentTime = 90;
    }
    return true;
  });
}

/** Read the actual animated pane's horizontal transform, excluding the inert copy. */
async function incomingOffset(page: Page): Promise<number> {
  return page
    .locator("main:not([data-file-snapshot])")
    .evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).m41);
}
