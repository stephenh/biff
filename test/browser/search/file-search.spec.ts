import type { Page } from "@playwright/test";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("File search", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("slash search counts only occurrences in the current file", async ({ page, biff }) => {
    // Given two changed files using the same variable
    await openFileSearchFixture(page, biff);

    // When searching with the file-local shortcut
    await page.keyboard.press("/");
    await page.getByRole("textbox", { name: "Search current file", exact: true }).fill("foo");

    // Then only the current file's three occurrences are counted
    await expect(page.locator(".file-find [role=status]")).toHaveText("3 matches");
  });

  test("file search highlights text spanning syntax tokens without rewriting source", async ({
    page,
    biff,
  }) => {
    // Given a rendered function call whose name and punctuation have separate syntax spans
    await openFileSearchFixture(page, biff);

    // When a literal search crosses those token boundaries
    await page.keyboard.press("/");
    await page
      .getByRole("textbox", { name: "Search current file", exact: true })
      .fill("consume(foo");

    // Then the highlight covers the exact text across the original nodes
    await expect.poll(() => highlightedFileSearchText(page)).toEqual(["consume(foo"]);
  });

  test("file search uses a yellow highlight inside the diff's shadow root", async ({
    page,
    biff,
  }) => {
    // Given searchable code in the reading surface
    await openFileSearchFixture(page, biff);

    // When the reader searches for a variable
    await page.keyboard.press("/");
    await page.getByRole("textbox", { name: "Search current file", exact: true }).fill("foo");

    // Then the source highlight uses the requested yellow background
    await expect
      .poll(() =>
        page
          .locator("[data-content] > [data-line]")
          .first()
          .evaluate(
            (row) => getComputedStyle(row, "::highlight(biff-file-search)").backgroundColor,
          ),
      )
      .toBe("rgb(246, 211, 101)");
  });

  test("file search steps through occurrences and wraps backwards within the file", async ({
    page,
    biff,
  }) => {
    // Given a variable used twice on one line, with another use earlier in the file
    await openFileSearchFixture(page, biff);
    await page.keyboard.press("/");
    await page.getByRole("textbox", { name: "Search current file", exact: true }).fill("foo");

    // When Enter selects the first occurrence and Shift+Enter wraps backwards
    await page.keyboard.press("Enter");
    await page.getByText("1 of 3 matches", { exact: true }).waitFor();
    await page.keyboard.press("Shift+Enter");

    // Then the last occurrence in this file is selected, not a match in the next file
    await expect(page.locator(".file-find [role=status]")).toHaveText("3 of 3 matches");
  });

  test("Escape clears file-search highlights", async ({ page, biff }) => {
    // Given an active search with painted occurrences
    await openFileSearchFixture(page, biff);
    await page.keyboard.press("/");
    await page.getByRole("textbox", { name: "Search current file", exact: true }).fill("foo");
    await page.getByText("3 matches", { exact: true }).waitFor();

    // When the reader dismisses the search
    await page.keyboard.press("Escape");

    // Then no search ranges remain painted
    await expect.poll(() => highlightedFileSearchText(page)).toEqual([]);
  });

  test("slash refocuses an existing file search after reading code", async ({ page, biff }) => {
    // Given an active search after the reader returns to the code
    await openFileSearchFixture(page, biff);
    await page.keyboard.press("/");
    const input = page.getByRole("textbox", { name: "Search current file", exact: true });
    await input.fill("foo");
    await page.getByRole("main", { name: "Diff reading surface" }).focus();

    // When the reader presses slash again
    await page.keyboard.press("/");

    // Then the existing query is ready to edit
    await expect(input).toBeFocused();
  });

  test("Ctrl+F keeps its query separate from file-local search", async ({ page, biff }) => {
    // Given a local search for a variable
    await openFileSearchFixture(page, biff);
    await page.keyboard.press("/");
    await page.getByRole("textbox", { name: "Search current file", exact: true }).fill("foo");

    // When the reader searches across files and then returns to local search
    await page.keyboard.press("Control+f");
    await page
      .getByRole("textbox", { name: "Search files and symbols", exact: true })
      .fill("other");
    await page.keyboard.press("Escape");
    await page.getByRole("main", { name: "Diff reading surface" }).focus();
    await page.keyboard.press("/");

    // Then the local symbol query is unchanged
    await expect(
      page.getByRole("textbox", { name: "Search current file", exact: true }),
    ).toHaveValue("foo");
  });

  test("file search reveals a match in omitted context after full source arrives", async ({
    page,
    biff,
  }) => {
    // Given a variable declaration outside the patch's context
    const oldSource = "const foo = 1;\n" + "// context\n".repeat(12) + "before();\n";
    const newSource = oldSource.replace("before();", "after(foo);");
    // And the full-source response is held while the reader starts searching
    const held = await holdRequests(page, "workingCopies.contents");
    await openWorkingCopy(page, biff, { "file.ts": { before: oldSource, after: newSource } });
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("/");
    await page.getByRole("textbox", { name: "Search current file", exact: true }).fill("foo");
    // Only the patch's line is searchable while the full source is held.
    await page.getByText("1 matches", { exact: true }).waitFor();

    // When full source arrives and match navigation wraps to the omitted declaration
    await held.waitForHeld(1);
    await held.release();
    await page.getByText("2 matches", { exact: true }).waitFor();
    await page.keyboard.press("Enter");
    await page.getByText("2 of 2 matches", { exact: true }).waitFor();
    await page.keyboard.press("Enter");

    // Then the declaration is expanded and focused at its original source coordinate
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "1");
  });

  test("slash search starts with selected source text", async ({ page, biff }) => {
    // Given a variable selected in the rendered source
    await openFileSearchFixture(page, biff);
    await page
      .locator("[data-content] > [data-line]")
      .first()
      .evaluate((row) => {
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const node = walker.currentNode as Text;
          const start = node.data.indexOf("foo");
          if (start < 0) continue;
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, start + 3);
          window.getSelection()!.removeAllRanges();
          window.getSelection()!.addRange(range);
          break;
        }
      });

    // When the reader presses slash
    await page.keyboard.press("/");

    // Then the selected symbol is ready to search without retyping it
    await expect(
      page.getByRole("textbox", { name: "Search current file", exact: true }),
    ).toHaveValue("foo");
  });

  test("file search reveals an occurrence inside folded imports", async ({ page, biff }) => {
    // Given imports collapsed above the current reading position
    await openWorkingCopy(page, biff, {
      "file.ts": { before: "", after: 'import { foo } from "module";\n\nconsume(foo);\n' },
    });
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("/");
    await page.getByRole("textbox", { name: "Search current file", exact: true }).fill("foo");

    // When the reader advances past the current use and wraps to its import
    await page.keyboard.press("Enter");
    await page.getByText("2 of 2 matches", { exact: true }).waitFor();
    await page.keyboard.press("Enter");

    // Then the import is expanded and focused
    await expect(page.locator("[data-biff-focused]")).toHaveText('import { foo } from "module";');
  });

  test("file search reveals occurrences in collapsed deleted code", async ({ page, biff }) => {
    // Given a replacement whose only use of the variable is on the old side
    await openWorkingCopy(page, biff, { "file.ts": { before: "old(foo);\n", after: "next();\n" } });
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("/");
    await page.getByRole("textbox", { name: "Search current file", exact: true }).fill("foo");

    // When the reader selects that occurrence
    await page.keyboard.press("Enter");

    // Then navigation reveals and selects the removed use
    await expect(page.locator("[data-biff-focused]")).toHaveText("old(foo);");
  });

  test("lowercase slash searches highlight every casing of a symbol", async ({ page, biff }) => {
    // Given differently cased symbols in the current file
    await openWorkingCopy(page, biff, {
      "file.ts": { before: "", after: "const foo = 1;\nconsume(Foo, FOO);\n" },
    });
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader searches with lowercase letters
    await page.keyboard.press("/");
    await page.getByRole("textbox", { name: "Search current file", exact: true }).fill("foo");

    // Then the original source text is highlighted regardless of case
    await expect.poll(() => highlightedFileSearchText(page)).toEqual(["foo", "Foo", "FOO"]);
  });

  test("typing an uppercase letter switches slash search highlights to exact case", async ({
    page,
    biff,
  }) => {
    // Given an active lowercase query matching all three casings
    await openWorkingCopy(page, biff, {
      "file.ts": { before: "", after: "const foo = 1;\nconsume(Foo, FOO);\n" },
    });
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("/");
    const input = page.getByRole("textbox", { name: "Search current file", exact: true });
    await input.fill("foo");
    await page.getByText("3 matches", { exact: true }).waitFor();

    // When the reader changes the query to include uppercase
    await input.fill("Foo");

    // Then stale differently cased highlights are removed immediately
    await expect.poll(() => highlightedFileSearchText(page)).toEqual(["Foo"]);
  });

  test("smart-case match navigation uses the same exact casing as highlights", async ({
    page,
    biff,
  }) => {
    // Given differently cased symbols on separate lines
    await openWorkingCopy(page, biff, {
      "file.ts": { before: "", after: "const foo = 1;\nconsume(Foo);\nconsume(FOO);\n" },
    });
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("/");
    await page.getByRole("textbox", { name: "Search current file", exact: true }).fill("Foo");

    // When selecting the first exact-case match
    await page.keyboard.press("Enter");

    // Then navigation skips the earlier lowercase spelling
    await expect(page.locator("[data-biff-focused]")).toHaveText("consume(Foo);");
  });
});

/** Open the `project` working copy, whose change edits `files`, and wait for a focused line. */
async function openWorkingCopy(
  page: Page,
  biff: Biff,
  files: Record<string, FileChange>,
): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({ id: "project", files });
  await page.goto("/workspaces/project");
  await page.locator("[data-biff-focused]").waitFor();
}

/** Open two new files that both use `foo`: `file.ts` three times, then `other.ts` once. */
async function openFileSearchFixture(page: Page, biff: Biff): Promise<void> {
  await openWorkingCopy(page, biff, {
    "file.ts": { before: "", after: "const foo = 1;\nconsume(foo, foo);\n" },
    "other.ts": { before: "", after: "const foo = 2;\n" },
  });
}

/** Inspect the browser's real highlight ranges, including ranges across syntax spans. */
async function highlightedFileSearchText(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(CSS.highlights.get("biff-file-search") ?? [], (range) => range.toString()),
  );
}
