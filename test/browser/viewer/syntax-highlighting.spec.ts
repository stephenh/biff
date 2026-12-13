import type { Page } from "@playwright/test";
import { createTwoFilesPatch } from "diff";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { syntaxContextFixture } from "../../fixtures/syntaxContext";
import { failRequests, holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

const declarationTokens = ["it", "(", '"hides proposed fields"', ",", "async", "()", "=>", "{"];

test.describe("Syntax highlighting", () => {
  test.use({ reducedMotion: "reduce" });

  test("a hunk beginning with a closing backtick retains normal syntax highlighting", async ({
    page,
    biff,
  }) => {
    // Given a template literal whose opening delimiter is omitted from the patch
    await createWorkingCopy(biff);
    // When the review loads its full syntax context
    await page.goto("/workspaces/fixture");

    // Then the test declaration is code rather than one template-string token
    await expect(declaration(page).locator(":scope > span")).toHaveText(declarationTokens);
  });

  test("background syntax context preserves the latest reading cursor", async ({ page, biff }) => {
    // Given an initial partial diff with its full-source response held
    await createWorkingCopy(biff);
    const held = await holdRequests(
      page,
      "workingCopies.contents",
      (input) => input.path !== "other.ts",
    );
    await page.goto("/workspaces/fixture");
    await declaration(page).click();
    // And the reader moves before source loading finishes
    await page.keyboard.press("j");
    const selected = page.locator("[data-biff-focused]");
    const text = await selected.textContent();

    // When the omitted syntax context arrives
    await held.waitForHeld(1);
    await held.release();
    await expect(declaration(page).locator(":scope > span")).toHaveText(declarationTokens);

    // Then it does not undo the reader's latest line selection
    await expect(selected).toHaveText(text!);
  });

  test("loading syntax context does not expand unchanged source", async ({ page, biff }) => {
    // Given a review with many unchanged snapshot lines
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");

    // When full-source syntax highlighting is ready
    await expect(declaration(page).locator(":scope > span")).toHaveText(declarationTokens);

    // Then omitted snapshot content stays collapsed
    await expect(
      page.locator("[data-content] > [data-line]").filter({ hasText: "Snapshot line 0" }),
    ).toHaveCount(0);
  });

  test("the frozen reference shares complete syntax context", async ({ page, biff }) => {
    // Given a correctly highlighted main-pane declaration
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await expect(declaration(page).locator(":scope > span")).toHaveText(declarationTokens);
    await declaration(page).click();

    // When the reader freezes it
    await page.keyboard.press("f");

    // Then the frozen declaration has the same complete syntax tokens
    await expect(page.locator("[data-biff-pinned]").locator(":scope > span")).toHaveText(
      declarationTokens,
    );
  });

  test("unavailable syntax context leaves the cached diff navigable", async ({ page, biff }) => {
    // Given a source lookup that fails
    await createWorkingCopy(biff);
    await failRequests(
      page,
      "workingCopies.contents",
      "Source unavailable",
      (input) => input.path !== "other.ts",
    );
    await page.goto("/workspaces/fixture");
    await declaration(page).click();

    // When the reader continues through the partial diff
    await page.keyboard.press("j");

    // Then source loading does not block normal review navigation
    await expect(page.locator("[data-biff-focused]")).toHaveText(
      "    const view = await render(<Component />);",
    );
  });

  test("late syntax context for a previous file does not change the current file", async ({
    page,
    biff,
  }) => {
    // Given the first file's source response is held
    await createWorkingCopy(biff);
    const held = await holdRequests(
      page,
      "workingCopies.contents",
      (input) => input.path !== "other.ts",
    );
    await page.goto("/workspaces/fixture");
    await declaration(page).waitFor();
    // And the reader has moved to another file
    await page.keyboard.press("l");
    await expect(page.locator("[data-biff-focused]")).toHaveText("const other = 2;");

    // When the previous file's response arrives
    await held.waitForHeld(1);
    await held.release();

    // Then the current reading file remains selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("const other = 2;");
  });
  test("reformatted calls highlight changed symbols rather than every argument", async ({
    page,
    biff,
  }) => {
    // Given a call expanded from one line to many, with one renamed argument
    const before =
      "const cellElement = renderFn(columnIndex, cellCss, content, row, rowStyle, undefined, cellOnClick, tooltip);\n";
    const after =
      "const cellElement = renderFn(\n  columnIndex,\n  cellCss,\n  renderedContent,\n  row,\n  rowStyle,\n  undefined,\n  cellOnClick,\n  tooltip,\n);\n";

    // When the actual viewer renders its patched Pierre word highlighting
    await openWorkingCopy(page, biff, { "file.ts": { before, after } });

    // Then only the new argument and added punctuation receive stronger emphasis
    await expect(page.locator('[data-line-type="change-addition"] [data-diff-span]')).toHaveText([
      "renderedContent",
      ",",
    ]);
  });

  test("new comment phrases have continuous highlights across their spaces", async ({
    page,
    biff,
  }) => {
    // Given a replacement comment in a hunk that also reformats a call
    const before = "// Previously\ncall(value);\n";
    const after = "// Given two authors that are in this state\ncall(\n  value\n);\n";

    // When the real viewer decorates the newly added phrase
    await openWorkingCopy(page, biff, { "file.ts": { before, after } });

    // Then its internal spaces share the words' stronger addition highlight
    await expect(page.locator('[data-line-type="change-addition"] [data-diff-span]')).toHaveText([
      "Given two authors that are in this state",
    ]);
  });

  test("returning to a file preserves its syntax and word highlights", async ({ page, biff }) => {
    // Given a highlighted file in a two-file review
    await openWorkingCopy(page, biff, {
      "first.ts": { after: "function firstA() {}\n\nfunction firstB() {}\n" },
      "second.ts": { after: "function secondA() {}\n\nfunction secondB() {}\n" },
    });
    await page.locator("[data-biff-focused]").waitFor();
    const before = await page
      .locator("[data-content] > [data-line]")
      .evaluateAll((rows) => rows.map((row) => row.innerHTML));

    // When switching to the other file and back
    await page.keyboard.press("l");
    await page.locator("[data-biff-focused]").filter({ hasText: "function secondA()" }).waitFor();
    await page.keyboard.press("h");
    await page.locator("[data-biff-focused]").filter({ hasText: "function firstA()" }).waitFor();

    // Then remounting without a shared token cache retains the same source and decorations
    const after = await page
      .locator("[data-content] > [data-line]")
      .evaluateAll((rows) => rows.map((row) => row.innerHTML));
    expect(after).toEqual(before);
  });

  test("the viewer highlights changed words in later paragraphs of a replacement", async ({
    page,
    biff,
  }) => {
    // Given two edited lines that now start separate paragraphs
    await openWorkingCopy(page, biff, {
      "README.md": {
        before: "Open the desktop app.\nPick the old file.\n",
        after: "Open the mobile app.\n\nPick the new file.\n",
      },
    });
    await page.locator("[data-biff-focused]").waitFor();
    // When I move to the second paragraph
    await page.keyboard.press("n");
    // Then the viewer compares it with the old text and highlights only the changed word
    await expect(page.locator('[data-biff-focused][data-line="3"] [data-diff-span]')).toHaveText([
      "new",
    ]);
  });
});

/**
 * Register the `fixture` working copy: a test file whose snapshot opens outside the diff's
 * context, then `other.ts`.
 */
async function createWorkingCopy(biff: Biff): Promise<void> {
  const contents = syntaxContextFixture();
  const other = { before: "const other = 1;\n", after: "const other = 2;\n" };
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Syntax context fixture",
    files: {
      [contents.oldFile.name]: {
        before: contents.oldFile.contents,
        after: contents.newFile.contents,
      },
      "other.ts": other,
    },
    patch: contents.patch + createTwoFilesPatch("other.ts", "other.ts", other.before, other.after),
  });
}

/** Find the source declaration without depending on its syntax span boundaries. */
function declaration(page: Page) {
  return page
    .getByRole("main", { name: "Diff reading surface", exact: true })
    .locator("[data-content] > [data-line]")
    .filter({ hasText: 'it("hides proposed fields"' });
}

/** Open the `fixture` working copy, whose change edits `files`. */
async function openWorkingCopy(
  page: Page,
  biff: Biff,
  files: Record<string, FileChange>,
): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({ id: "fixture", files });
  await page.goto("/workspaces/fixture");
}
