import type { Page } from "@playwright/test";
import { failRequests, holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Unmodified context expansion", () => {
  test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

  test("expanding unmodified lines retains the focused source coordinate", async ({
    page,
    biff,
  }) => {
    // Given a focused hunk after a large omitted section
    await openContextReview(page, biff);
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed1500 = 1500;" })
      .waitFor();

    // When all unmodified context is expanded
    await page.keyboard.press("u");
    await page.locator('[data-content] > [data-line="1491"]').waitFor();

    // Then the cursor still identifies the same source line
    await expect(page.locator("[data-biff-focused]")).toHaveText("const changed1500 = 1500;");
  });

  test("expanding unmodified lines keeps the focused row centered", async ({ page, biff }) => {
    // Given a centered hunk after a large omitted section
    await openContextReview(page, biff);
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed1500 = 1500;" })
      .waitFor();

    // When expansion changes the virtualized window above the cursor
    await page.keyboard.press("u");
    await page.locator('[data-content] > [data-line="1491"]').waitFor();

    // Then the focused row settles in the middle of the reading viewport
    await expect.poll(() => focusedCenterOffset(page)).toBeLessThan(2);
  });

  test("collapsing unmodified lines keeps the focused row centered", async ({ page, biff }) => {
    // Given expanded context around the second hunk
    await openContextReview(page, biff);
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed1500 = 1500;" })
      .waitFor();
    // And the surrounding source has been expanded
    await page.keyboard.press("u");
    await page.locator('[data-content] > [data-line="1491"]').waitFor();

    // When the unmodified context is collapsed again
    await page.keyboard.press("u");
    await page.locator('[data-content] > [data-line="1491"]').waitFor({ state: "hidden" });

    // Then the selected hunk stays centered after the reverse layout change
    await expect.poll(() => focusedCenterOffset(page)).toBeLessThan(2);
  });

  test("releasing a context peek retains the focused row in the middle", async ({ page, biff }) => {
    // Given temporary context around a centered hunk
    await openContextReview(page, biff);
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed1500 = 1500;" })
      .waitFor();
    // And the reader is holding Shift+U
    await page.keyboard.down("Shift");
    await page.keyboard.down("u");
    await page.locator('[data-content] > [data-line="1491"]').waitFor();

    // When the peek is released
    await page.keyboard.up("u");
    await page.keyboard.up("Shift");
    await page.locator('[data-content] > [data-line="1491"]').waitFor({ state: "hidden" });

    // Then collapsing the temporary context does not lose the reading position
    await expect.poll(() => focusedCenterOffset(page)).toBeLessThan(2);
  });

  test("clicking a native context expander retains the focused hunk", async ({ page, biff }) => {
    // Given a focused hunk immediately below a native collapsed-context separator
    await openContextReview(page, biff);
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed1500 = 1500;" })
      .waitFor();

    // When the reader expands the preceding unmodified lines with the mouse
    await page
      .locator('[data-gutter] [data-expand-index="1"] [data-expand-down]')
      .click({ timeout: 5000 });
    await page.locator('[data-content] > [data-line="1491"]').waitFor({ timeout: 5000 });

    // Then native expansion centers the same keyboard reading cursor
    await expect.poll(() => focusedCenterOffset(page)).toBeLessThan(2);
  });

  test("source hydration retains a newer line selected while expansion is loading", async ({
    page,
    biff,
  }) => {
    // Given an uncached source lookup after the initial syntax lookup failed
    await createWorkingCopy(biff);
    const failing = await failRequests(page, "workingCopies.contents", "Source unavailable");
    const initial = page.waitForResponse((response) => isContents(response.url()));
    await page.goto("/workspaces/fixture");
    await initial;
    await failing.stop();
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed10 = 10;" })
      .waitFor();
    // And a held retry for expanding unmodified lines
    const held = await holdRequests(page, "workingCopies.contents");
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed1500 = 1500;" })
      .waitFor();
    const started = page.waitForRequest((request) => isContents(request.url()));
    await page.keyboard.press("u");
    await started;

    // When navigation moves to a newer line before the full source arrives
    await page.keyboard.press("j");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const value1501 = 1501;" })
      .waitFor({ timeout: 5000 });
    await held.release();
    await page.locator('[data-content] > [data-line="1491"]').waitFor();

    // Then hydration does not restore the obsolete pre-expansion cursor
    await expect(page.locator("[data-biff-focused]")).toHaveText("const value1501 = 1501;");
  });
});

/** Register the `fixture` working copy, whose 2000-line `large.ts` changes lines 11 and 1501. */
async function createWorkingCopy(biff: Biff): Promise<void> {
  const lines = Array.from({ length: 2000 }, (_, index) => `const value${index} = ${index};`);
  const before = `${lines.join("\n")}\n`;
  lines[10] = "const changed10 = 10;";
  lines[1500] = "const changed1500 = 1500;";
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Context expansion fixture",
    files: { "large.ts": { before, after: `${lines.join("\n")}\n` } },
  });
}

/** Load syntax context before exercising the already-hydrated expansion path. */
async function openContextReview(page: Page, biff: Biff): Promise<void> {
  await createWorkingCopy(biff);
  const loaded = page.waitForResponse((response) => isContents(response.url()));
  await page.goto("/workspaces/fixture");
  await loaded;
  await page.locator("[data-biff-focused]").filter({ hasText: "const changed10 = 10;" }).waitFor();
}

/** Whether a URL requests file contents, which the viewer loads for syntax highlighting and context. */
function isContents(url: string): boolean {
  return /\/api\/trpc\/(?:pr|workingCopies)\.contents(?:\?|$)/.test(url);
}

/** Measure visual focus independently of renderer indexes and virtual scroll estimates. */
async function focusedCenterOffset(page: Page): Promise<number> {
  return page.evaluate(() => {
    const viewport = document.querySelector<HTMLElement>('main[aria-label="Diff reading surface"]');
    const row = viewport
      ?.querySelector("diffs-container")
      ?.shadowRoot?.querySelector("[data-biff-focused]");
    if (!viewport || !row) return Infinity;
    const line = row.getBoundingClientRect();
    return Math.abs(
      line.top + line.height / 2 - viewport.getBoundingClientRect().top - viewport.clientHeight / 2,
    );
  });
}
