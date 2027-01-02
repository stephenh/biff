import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { filesFromPatch } from "../../fakes/FakeWorkingCopyProvider";
import { expect, type Biff } from "./server";

/** The demo review's diff: `src/reviews.ts`, `src/schema/review.graphql` and `src/settings.json`. */
const demoPatch = readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8");

/** Start at the lower follow boundary so animation tests do not depend on the file-load position. */
export async function openScrollingReview(page: Page, biff: Biff) {
  const lines = Array.from({ length: 100 }, (_, index) => `+const value${index} = ${index};`).join(
    "\n",
  );
  await page.clock.resume();
  await openFixtureReview(
    page,
    biff,
    `diff --git a/long.ts b/long.ts\nnew file mode 100644\n--- /dev/null\n+++ b/long.ts\n@@ -0,0 +1,100 @@\n${lines}\n`,
  );
  await page.locator("[data-biff-focused]").waitFor();
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await page.locator("main").focus();
  for (let step = 0; step < 10; step++) await page.keyboard.press("j");
  await page.locator("main").evaluate((element) => {
    element.scrollTop -= element.clientHeight * 0.1;
  });
  await page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
}

/** Open supplied patch data through the working-copy API rather than demo controls. */
export async function openFixtureReview(page: Page, biff: Biff, patch: string) {
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Viewer fixture",
    files: filesFromPatch(patch),
    patch,
  });
  await page.goto("/workspaces/fixture");
  await page.locator("[data-biff-focused]").waitFor();
}

/**
 * Open `demo.diff`, wait for syntax highlighting and fonts, then pause the browser's clock.
 *
 * Tests then advance time themselves. I.e. a test runs the clock for 50 ms to finish a hover delay.
 */
export async function openDemoReview(page: Page, biff: Biff) {
  await openFixtureReview(page, biff, demoPatch);
  // Wait for syntax highlighting as well as the native folded rows.
  await page.locator('[data-line] span[style*="color"]').first().waitFor({ state: "attached" });
  // Font swaps resize the viewport; allow its layout observers to run before freezing browser time.
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
  });
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
}

/** Supply enough unchanged context for Pierre's native unmodified-lines section. */
export async function openLongContext(page: Page, biff: Biff) {
  // Let the native virtualizer mount its first window before freezing animation time.
  await page.clock.resume();
  const context = Array.from({ length: 40 }, (_, index) => `context ${index}\n`).join("");
  await biff.fakes.workingCopies.create.mutate({
    id: "context",
    description: "Context fixture",
    files: {
      "context.txt": {
        before: `old first\n${context}old last\n`,
        after: `new first\n${context}new last\n`,
      },
    },
    patch:
      "diff --git a/context.txt b/context.txt\n--- a/context.txt\n+++ b/context.txt\n@@ -1,2 +1,2 @@\n-old first\n+new first\n context 0\n@@ -41,2 +41,2 @@\n context 39\n-old last\n+new last\n",
  });
  await page.goto("/workspaces/context");
  await expect(page.locator("[data-line]").filter({ hasText: "new first" })).toBeVisible();
  await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toHaveCount(0);
}

/** Measure rendered rows in Chromium: DOM emulators cannot verify grid collapse. */
export async function rowHeights(rows: Locator): Promise<number[]> {
  return rows.evaluateAll((elements) =>
    elements.map((element) => element.getBoundingClientRect().height),
  );
}

/** A new file, a deleted file, and an existing file whose patch contains only additions. */
export const fileStatusPatch =
  "diff --git a/added.ts b/added.ts\nnew file mode 100644\n--- /dev/null\n+++ b/added.ts\n@@ -0,0 +1 @@\n+export const added = 1;\n" +
  "diff --git a/deleted.ts b/deleted.ts\ndeleted file mode 100644\n--- a/deleted.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const deleted = 1;\n" +
  "diff --git a/updated.ts b/updated.ts\n--- a/updated.ts\n+++ b/updated.ts\n@@ -1 +1,2 @@\n export const existing = 1;\n+export const added = 2;\n";
