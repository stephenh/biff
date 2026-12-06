import type { Page } from "@playwright/test";
import { createTwoFilesPatch } from "diff";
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
      "workspaces.contents",
      (input) => input.path !== "other.ts",
    );
    await page.goto("/workspaces/fixture");
    await declaration(page).click();
    // And the reader moves before source loading finishes
    await page.keyboard.press("j");
    const selected = page.locator("[data-biff-focused]");
    const text = await selected.textContent();

    // When the omitted syntax context arrives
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
      "workspaces.contents",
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
      "workspaces.contents",
      (input) => input.path !== "other.ts",
    );
    await page.goto("/workspaces/fixture");
    await declaration(page).waitFor();
    // And the reader has moved to another file
    await page.keyboard.press("l");
    await expect(page.locator("[data-biff-focused]")).toHaveText("const other = 2;");

    // When the previous file's response arrives
    await held.release();

    // Then the current reading file remains selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("const other = 2;");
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
