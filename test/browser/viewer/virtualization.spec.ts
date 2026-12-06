import type { Page } from "@playwright/test";
import { createTwoFilesPatch } from "diff";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { expect, test, type Biff } from "../support/server";

test.describe("Native diff virtualization", () => {
  test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

  test("multiplying file length does not multiply mounted source rows", async ({ page, biff }) => {
    // Given two reviews with the same viewport and different source lengths
    await openLargeReview(page, biff, 100);
    const smaller = await page.locator("[data-content] > [data-line]").count();

    // When a review ten times as large is opened
    await biff.fakes.workingCopies.delete.mutate({ id: "fixture" });
    await openLargeReview(page, biff, 1000);
    const larger = await page.locator("[data-content] > [data-line]").count();

    // Then mounted rows remain bounded by the viewport and native overscan
    expect(larger).toBeLessThanOrEqual(smaller + 100);
    expect(larger).toBeLessThan(250);
  });

  test("search reveals an offscreen source row and hunk navigation works in both directions", async ({
    page,
    biff,
  }) => {
    // Given the last business edit is outside the mounted window
    await openLargeReview(page, biff, 100);
    await expect(page.locator('[data-line="1981"]')).toHaveCount(0);

    // When search selects that source coordinate and navigation moves back and forth
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("newValue99");
    await page.locator(".search-result").click();
    await expect(page.locator("[data-biff-focused]")).toHaveText("const newValue99 = 99;");
    await page.keyboard.press("p");
    await expect(page.locator("[data-biff-focused]")).toHaveText("const newValue98 = 98;");
    await page.keyboard.press("n");

    // Then the same source row is focused inside a bounded mounted window
    await expect(page.locator("[data-biff-focused]")).toHaveText("const newValue99 = 99;");
    expect(await page.locator("[data-content] > [data-line]").count()).toBeLessThan(250);
  });

  test("line navigation crosses the mounted window in both directions", async ({ page, biff }) => {
    // Given a file larger than the native window
    await openLargeReview(page, biff, 100);

    // When the cursor moves beyond the initial window and returns
    for (let index = 0; index < 180; index++) await page.keyboard.press("j");
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "181");
    for (let index = 0; index < 180; index++) await page.keyboard.press("k");

    // Then it reaches the original source coordinate
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "1");
  });

  test("a comment jump from a deep-linked file reveals its offscreen source coordinate", async ({
    page,
    biff,
  }) => {
    // Given a PR discussion on an unmounted line in a deep-linked file
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      title: "Virtual review",
      ...largeChange(100),
    });
    await biff.fakes.comments.create.mutate({
      alias: "example/repo/1",
      author: "reviewer",
      body: "Offscreen discussion",
      path: "large.ts",
      line: 1981,
    });
    await page.goto("/pr/example/repo/1/f/large.ts");
    await page.locator("[data-biff-focused]").waitFor();

    // When the discussion's source link is followed
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.getByRole("button", { name: "Go to code", exact: true }).click();

    // Then source focus and its gutter marker appear in the native window
    await expect(page.locator("[data-biff-focused]")).toHaveText("const newValue99 = 99;");
    await expect(page.locator("[data-biff-comments]")).toHaveCount(1);
  });

  test("font-size and viewport changes retain an offscreen navigation target", async ({
    page,
    biff,
  }) => {
    // Given a source coordinate revealed near the end of a large file
    await openLargeReview(page, biff, 100);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("newValue99");
    await page.locator(".search-result").click();
    await expect(page.locator("[data-biff-focused]")).toHaveText("const newValue99 = 99;");

    // When typography changes and the viewport becomes narrow enough to wrap code
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("slider", { name: "Text size" }).fill("34");
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 600, height: 900 });

    // Then the same source row remains visible with a bounded mounted window
    await expect(page.locator("[data-biff-focused]")).toHaveText("const newValue99 = 99;");
    await expect(page.locator("[data-biff-focused]")).toBeInViewport();
    expect(await page.locator("[data-content] > [data-line]").count()).toBeLessThan(250);
  });

  test("search hydrates omitted context without mounting the entire source", async ({
    page,
    biff,
  }) => {
    // Given two distant edits with the search target omitted from the patch
    const lines = Array.from({ length: 2000 }, (_, index) => `const context${index} = ${index};`);
    lines[1000] = "const hiddenNeedle = 1000;";
    const oldSource = `${lines.join("\n")}\n`;
    lines[0] = "const firstChange = 1;";
    lines[1999] = "const lastChange = 2;";
    await openSourceReview(page, biff, oldSource, `${lines.join("\n")}\n`);

    // When the omitted source coordinate is selected from search
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("hiddenNeedle");
    await page.locator(".search-result").click();

    // Then hydration reveals the correct source row in a bounded native window
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "1001");
    await expect(page.locator("[data-biff-focused]")).toHaveText("const hiddenNeedle = 1000;");
    expect(await page.locator("[data-content] > [data-line]").count()).toBeLessThan(250);
  });

  test("large import folds expand into a bounded window with original source coordinates", async ({
    page,
    biff,
  }) => {
    // Given an import replacement much larger than a viewport
    const oldSource =
      Array.from(
        { length: 300 },
        (_, index) => `import { Old${index} } from "module${index}";`,
      ).join("\n") + "\n\nconst body = 1;\n";
    const newSource = oldSource.replaceAll("Old", "New").replace("body = 1", "body = 2");
    await openSourceReview(page, biff, oldSource, newSource);

    // When imports are expanded and an offscreen import is selected
    await page.locator("[data-fold-toggle][aria-expanded=false]").first().click();
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("New250");
    await page.locator(".search-result").click();

    // Then native folding and virtualization preserve the new-file coordinate
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "251");
    await expect(page.locator("[data-biff-focused]")).toHaveText(
      'import { New250 } from "module250";',
    );
    expect(await page.locator("[data-content] > [data-line]").count()).toBeLessThan(250);
  });

  test("collapsed imports do not duplicate boundary rows during incremental scrolling", async ({
    page,
    biff,
  }) => {
    // Given a folded import header followed by several virtual windows of additions
    const source =
      'import { value } from "module";\n\n' +
      Array.from({ length: 300 }, (_, index) => `const value${index} = ${index};\n`).join("");
    await openSourceReview(page, biff, "", source);

    // When the window grows, shrinks, and crosses the collapsed header in both directions
    for (let index = 0; index < 180; index++) await page.keyboard.press("j");
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "183");
    for (let index = 0; index < 180; index++) await page.keyboard.press("k");
    for (let index = 0; index < 180; index++) await page.keyboard.press("j");

    // Then each keypress still advances to the intended source coordinate
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "183");
  });

  test("a short final source block stays visible when scrolling to the bottom", async ({
    page,
    biff,
  }) => {
    // Given a file whose final function crosses the last 50-row virtualization boundary
    const source =
      Array.from({ length: 254 }, (_, index) => `const value${index} = ${index};\n`).join("") +
      "/** The last helper must remain readable at the bottom. */\nfunction sqlTableSources() {\n  return [];\n}\n";
    await openSourceReview(page, biff, "", source);
    // When scrolling down through overlapping windows and reaching the bottom padding
    const viewport = page.getByRole("main", { name: "Diff reading surface" });
    const height = await viewport.evaluate((element) => element.scrollHeight);
    for (let top = 0; top < height; top += 400) {
      await viewport.evaluate((element, offset) => {
        element.scrollTop = offset;
      }, top);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
    }
    // Then the final function remains in the visible source instead of becoming an empty buffer
    await expect(
      page
        .locator("[data-content] > [data-line]")
        .filter({ hasText: "function sqlTableSources()" }),
    ).toBeInViewport();
  });
});

/**
 * `large.ts` with `blocks` blocks of 20 lines, each a one-line change and 19 context lines.
 *
 * The diff is one hunk over the whole file, so the review splits it into semantic hunks itself.
 * I.e. 100 blocks give a 2000-line file whose last change is line 1981.
 */
function largeChange(blocks: number): { files: Record<string, FileChange>; patch: string } {
  const lines = Array.from({ length: blocks }, (_, index) => [
    `-const oldValue${index} = ${index};`,
    `+const newValue${index} = ${index};`,
    ...Array.from({ length: 19 }, (_, offset) => ` const context${index}_${offset} = ${offset};`),
  ]).flat();
  return {
    files: { "large.ts": { before: side(lines, "-"), after: side(lines, "+") } },
    patch: `diff --git a/large.ts b/large.ts\n--- a/large.ts\n+++ b/large.ts\n@@ -1,${blocks * 20} +1,${blocks * 20} @@\n${lines.join("\n")}\n`,
  };
}

/** One side of diff lines as file text: the context lines and the lines starting with `sign`. */
function side(lines: string[], sign: "-" | "+"): string {
  return lines
    .filter((line) => line[0] === " " || line[0] === sign)
    .map((line) => `${line.slice(1)}\n`)
    .join("");
}

/** Use ordinary patch metadata so the test also exercises semantic review splitting. */
async function openLargeReview(page: Page, biff: Biff, blocks: number) {
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Virtualization fixture",
    ...largeChange(blocks),
  });
  await page.goto("/workspaces/fixture");
  await page.locator("[data-biff-focused]").waitFor();
}

/** Open the `fixture` working copy, whose one change edits `large.ts`, with its full source. */
async function openSourceReview(page: Page, biff: Biff, oldSource: string, newSource: string) {
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Source fixture",
    files: { "large.ts": { before: oldSource, after: newSource } },
    patch: createTwoFilesPatch("large.ts", "large.ts", oldSource, newSource),
  });
  await page.goto("/workspaces/fixture");
  await page.locator("[data-biff-focused]").waitFor();
}
