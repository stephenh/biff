import type { Page } from "@playwright/test";
import { createTwoFilesPatch } from "diff";
import { failRequests, holdRequests, recordRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Frozen diff", () => {
  test.use({ viewport: { width: 1600, height: 1000 }, reducedMotion: "reduce" });

  test("f opens a reference at the selected source line", async ({ page, biff }) => {
    // Given the main review cursor on a business hunk
    await openReview(page, biff);
    // When the reader freezes it
    await page.keyboard.press("f");

    // Then the reference highlights that source coordinate in its own viewport
    await expect(page.locator("[data-biff-pinned]")).toHaveText("const changed10 = 10;");
    await expect(page.locator("[data-biff-pinned]")).toBeInViewport();
  });

  test("line navigation still belongs to the main reviewer", async ({ page, biff }) => {
    // Given a frozen reference
    await openReview(page, biff);
    await page.keyboard.press("f");
    await page.locator("[data-biff-pinned]").waitFor();

    // When the reader continues down in the main pane
    await page.keyboard.press("j");

    // Then its cursor advances without entering the reference
    await expect(page.locator("[data-biff-focused]")).toHaveText("const value11 = 11;");
  });

  test("the reference remains frozen across main-pane file switches", async ({ page, biff }) => {
    // Given a frozen reference to the first file
    await openReview(page, biff);
    await page.keyboard.press("f");
    await page.locator("[data-biff-pinned]").waitFor();

    // When the main reviewer opens another file
    await page.keyboard.press("l");
    await expect(page.locator("[data-biff-focused]")).toHaveText("const other = 2;");

    // Then the original file and line remain in the reference
    await expect(page.locator("[data-biff-pinned]")).toHaveText("const changed10 = 10;");
  });

  test("f replaces the reference with the current main-pane line", async ({ page, biff }) => {
    // Given an existing frozen reference
    await openReview(page, biff);
    await page.keyboard.press("f");
    await page.locator("[data-biff-pinned]").waitFor();

    // When the reader freezes a different line
    await page.keyboard.press("j");
    await page.keyboard.press("f");

    // Then the single reference points at the new line
    await expect(page.locator("[data-biff-pinned]")).toHaveText("const value11 = 11;");
  });

  test("Escape closes the reference without resetting the main cursor", async ({ page, biff }) => {
    // Given a frozen reference and a main cursor that has moved on
    await openReview(page, biff);
    await page.keyboard.press("f");
    await page.locator("[data-biff-pinned]").waitFor();
    await page.keyboard.press("j");

    // When the reader closes the split
    await page.keyboard.press("Escape");

    // Then the main reviewer retains its reading position
    await expect(page.getByRole("complementary", { name: "Frozen diff", exact: true })).toHaveCount(
      0,
    );
    await expect(page.locator("[data-biff-focused]")).toHaveText("const value11 = 11;");
  });

  test("scrolling the reference does not scroll the main reviewer", async ({ page, biff }) => {
    // Given the reference expanded to include the entire source
    await openReview(page, biff);
    await page.keyboard.press("f");
    await page
      .getByRole("button", { name: "Show unmodified lines in frozen diff", exact: true })
      .click();
    await expect(page.locator("[data-biff-pinned]")).toBeInViewport();
    const main = page.getByRole("main", { name: "Diff reading surface", exact: true });
    const top = await main.evaluate((element) => element.scrollTop);

    // When the reader scrolls far down in the reference
    const reference = page.getByLabel("Frozen diff reading surface", { exact: true });
    await reference.hover();
    await page.mouse.wheel(0, 6000);
    await expect
      .poll(() => reference.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(5000);

    // Then the main scroll position is unchanged
    await expect.poll(() => main.evaluate((element) => element.scrollTop)).toBeCloseTo(top, 0);
  });

  test("the reference uses a bounded native window even with full context", async ({
    page,
    biff,
  }) => {
    // Given a reference with two thousand source lines available
    await openReview(page, biff);
    await page.keyboard.press("f");
    await page
      .getByRole("button", { name: "Show unmodified lines in frozen diff", exact: true })
      .click();
    const reference = page.getByLabel("Frozen diff reading surface", { exact: true });

    // When its window moves far beyond the frozen line
    await reference.evaluate((element) => {
      element.scrollTop = 30_000;
    });
    await expect(page.locator("[data-biff-pinned]")).toHaveCount(0);

    // Then only a viewport-sized subset of the reference is mounted
    expect(await reference.locator("[data-content] > [data-line]").count()).toBeLessThan(250);
  });

  test("return to frozen line reveals it after independent scrolling", async ({ page, biff }) => {
    // Given a reference scrolled away from its original pin
    await openReview(page, biff);
    await page.keyboard.press("f");
    await page
      .getByRole("button", { name: "Show unmodified lines in frozen diff", exact: true })
      .click();
    await page.getByLabel("Frozen diff reading surface", { exact: true }).evaluate((element) => {
      element.scrollTop = 30_000;
    });
    await expect(page.locator("[data-biff-pinned]")).toHaveCount(0);

    // When the reader returns to the pin
    await page.getByRole("button", { name: "Return to frozen line", exact: true }).click();

    // Then the original line is mounted and visible again
    await expect(page.locator("[data-biff-pinned]")).toBeInViewport();
    await expect(page.locator("[data-biff-pinned]")).toHaveText("const changed10 = 10;");
  });

  test("freezing a distant search result reveals the correct source coordinate", async ({
    page,
    biff,
  }) => {
    // Given the cursor moved to a distant hunk
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("changed1500");
    await page.locator(".search-result").click();
    await expect(page.locator("[data-biff-focused]")).toHaveText("const changed1500 = 1500;");

    // When that line is frozen
    await page.keyboard.press("f");

    // Then the reference opens at the distant source line, not the first hunk
    await expect(page.locator("[data-biff-pinned]")).toHaveText("const changed1500 = 1500;");
    await expect(page.locator("[data-biff-pinned]")).toBeInViewport();
  });

  test("freezing a deleted line retains the old side", async ({ page, biff }) => {
    // Given the cursor on a revealed deletion
    await openReview(page, biff);
    await page.keyboard.press("d");
    await page.keyboard.press("k");
    await expect(page.locator("[data-biff-focused]")).toHaveText("const value10 = 10;");

    // When the old line is frozen
    await page.keyboard.press("f");

    // Then the reference shows the deletion rather than the same-numbered addition
    await expect(page.locator("[data-biff-pinned]")).toHaveText("const value10 = 10;");
    await expect(page.locator("[data-biff-pinned]")).toBeInViewport();
  });

  test("reference import expansion does not change the main pane's folds", async ({
    page,
    biff,
  }) => {
    // Given a frozen file with collapsed import changes
    await openReview(page, biff);
    await page.keyboard.press("f");
    const reference = page.getByLabel("Frozen diff reading surface", { exact: true });
    await reference.evaluate((element) => {
      element.scrollTop = 0;
    });

    // When the reference's import group is expanded
    await reference.locator("[data-fold-toggle][data-separator-content]").click();
    await reference.locator("[data-host-fold-expanded]").first().waitFor();

    // Then the main review still has no expanded import rows
    await expect(
      page
        .getByRole("main", { name: "Diff reading surface", exact: true })
        .locator("[data-host-fold-expanded]"),
    ).toHaveCount(0);
  });

  test("resizing the split retains the main source cursor", async ({ page, biff }) => {
    // Given a frozen comparison
    await openReview(page, biff);
    await page.keyboard.press("f");
    await page.locator("[data-biff-pinned]").waitFor();

    // When the keyboard resizes the divider
    const divider = page.getByRole("separator", { name: "Resize frozen diff", exact: true });
    await divider.focus();
    await divider.press("ArrowLeft");

    // Then resize does not run the main review's previous-file shortcut
    await expect(page.locator("[data-biff-focused]")).toHaveText("const changed10 = 10;");
    await expect(page.locator("[data-biff-focused]")).toBeInViewport();
  });

  test("freezing hydrated unmodified context retains its source coordinate", async ({
    page,
    biff,
  }) => {
    // Given a search result in context omitted from the original patch
    await openReview(page, biff);
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("const value1000 =");
    await page.locator(".search-result").click();
    await expect(page.locator("[data-biff-focused]")).toHaveText("const value1000 = 1000;");

    // When the reader freezes the hydrated line
    await page.keyboard.press("f");

    // Then the reference also reveals the omitted source coordinate
    await expect(page.locator("[data-biff-pinned]")).toHaveText("const value1000 = 1000;");
    await expect(page.locator("[data-biff-pinned]")).toBeInViewport();
  });

  test("loading reference context does not block main-pane navigation", async ({ page, biff }) => {
    // Given a reference whose full source is uncached
    await createWorkingCopy(biff);
    await openUncachedReference(page, 1);
    // And its source request is held
    const held = await holdRequests(page, "workingCopies.contents");
    const requested = page.waitForRequest((request) => isContents(request.url()));
    await page
      .getByRole("button", { name: "Show unmodified lines in frozen diff", exact: true })
      .click();
    await requested;

    // When the reader switches the main reviewer to another file
    await page.keyboard.press("l");

    // Then the main file opens before reference loading completes
    await expect(page.locator("[data-biff-focused]")).toHaveText("const other = 2;");
    await held.release();
  });

  test("failed reference context loading can be retried", async ({ page, biff }) => {
    // Given both the initial syntax lookup and the first reference lookup fail
    await createWorkingCopy(biff);
    await openUncachedReference(page, 2);

    // When the reader retries the reference lookup and scrolls into omitted context
    const reference = await retryReferenceContext(page);
    await reference.evaluate((element) => {
      element.scrollTop = 30_000;
    });

    // Then full source is available beyond the original patch's context
    await expect
      .poll(async () =>
        Number(
          await reference.locator("[data-content] > [data-line]").first().getAttribute("data-line"),
        ),
      )
      .toBeGreaterThan(500);
  });

  test("typing f in file search does not open a reference", async ({ page, biff }) => {
    // Given focus in the current-file search field
    await openReview(page, biff);
    await page.keyboard.press("/");

    // When the reader types f
    await page.getByRole("textbox", { name: "Search current file", exact: true }).press("f");

    // Then typing does not run the freeze shortcut
    await expect(page.getByRole("complementary", { name: "Frozen diff", exact: true })).toHaveCount(
      0,
    );
  });

  test("Escape closes file search before closing the reference", async ({ page, biff }) => {
    // Given a frozen reference with current-file search open
    await openReview(page, biff);
    await page.keyboard.press("f");
    await page.locator("[data-biff-pinned]").waitFor();
    await page.keyboard.press("/");

    // When the reader dismisses file search
    await page.keyboard.press("Escape");

    // Then the frozen comparison remains available
    await expect(
      page.getByRole("complementary", { name: "Frozen diff", exact: true }),
    ).toBeVisible();
  });

  test("review completion applies only to the main pane's current file", async ({ page, biff }) => {
    // Given a reference frozen on the first file
    await openReview(page, biff);
    await page.keyboard.press("f");
    await page.locator("[data-biff-pinned]").waitFor();
    // And the browser's approval saves are recorded
    const saves = recordRequests(page, "review.saveApprovals");

    // When the reader reviews the second file from the main pane
    await page.keyboard.press("l");
    await expect(page.locator("[data-biff-focused]")).toHaveText("const other = 2;");
    await page.keyboard.press("Space");

    // Then only the second file's hunk is acknowledged
    await expect
      .poll(() => saves.flatMap((save) => save.changes.map((change) => change.identity.path)))
      .toEqual(["other.ts"]);
  });

  test("retrying reference hydration does not reuse partial syntax tokens for full-source rows", async ({
    page,
    biff,
  }) => {
    // Given an uncached source whose initial and reference lookups fail
    await createWorkingCopy(biff);
    await openUncachedReference(page, 2);
    // And renderer errors are recorded even if React recovers before the final assertion
    const errors: string[] = [];
    page.on("console", (message) => {
      if (
        message.type() === "error" &&
        message.text().includes("DiffHunksRenderer.processDiffResult")
      )
        errors.push(message.text());
    });
    // When the successful retry hydrates both reading panes
    await retryReferenceContext(page);
    // Then rendering never throws before recovering to the final source window
    expect(errors).toEqual([]);
  });
});

/** Open the review while its first `failures` source lookups fail, then freeze the focused line. */
async function openUncachedReference(page: Page, failures: number) {
  // The filter runs once per request, so the first `failures` source lookups fail.
  let remaining = failures;
  await failRequests(
    page,
    "workingCopies.contents",
    "Source temporarily unavailable",
    () => remaining-- > 0,
  );
  const initialLookup = page.waitForResponse((response) => isContents(response.url()));
  await page.goto("/workspaces/fixture");
  await initialLookup;
  await expect(page.locator("[data-biff-focused]")).toHaveText("const changed10 = 10;");
  await page.keyboard.press("f");
}

/** Retry the reference's own failure, not the shell's separate initial source failure. */
async function retryReferenceContext(page: Page) {
  await page
    .getByRole("button", { name: "Show unmodified lines in frozen diff", exact: true })
    .click();
  const frozen = page.getByRole("complementary", { name: "Frozen diff", exact: true });
  await frozen.getByRole("button", { name: /Activity: .*attention/ }).click();
  const activity = frozen.getByRole("dialog", { name: "Activity", exact: true });
  await activity.getByText("Source temporarily unavailable", { exact: true }).waitFor();
  await activity.getByRole("button", { name: "Retry", exact: true }).click();
  const reference = page.getByLabel("Frozen diff reading surface", { exact: true });
  await reference.locator('[data-content] > [data-line="30"]').waitFor();
  return reference;
}

/**
 * Register the `fixture` working copy: a long, source-hydratable `large.ts` and a second file.
 *
 * `large.ts` changes its import and lines 13 and 1503, which hold `value10` and `value1500`.
 */
async function createWorkingCopy(biff: Biff): Promise<void> {
  const before =
    'import { Before } from "module";\n\n' +
    Array.from({ length: 2000 }, (_, index) => `const value${index} = ${index};\n`).join("");
  const after = before
    .replace("Before", "After")
    .replace("value10 = 10", "changed10 = 10")
    .replace("value1500 = 1500", "changed1500 = 1500");
  const other = { before: "const other = 1;\n", after: "const other = 2;\n" };
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Frozen diff fixture",
    files: { "large.ts": { before, after }, "other.ts": other },
    patch:
      createTwoFilesPatch("large.ts", "large.ts", before, after) +
      createTwoFilesPatch("other.ts", "other.ts", other.before, other.after),
  });
}

/** Open the review and wait for its first business hunk. */
async function openReview(page: Page, biff: Biff): Promise<void> {
  await createWorkingCopy(biff);
  await page.goto("/workspaces/fixture");
  await expect(page.locator("[data-biff-focused]")).toHaveText("const changed10 = 10;");
}

/** Whether a URL requests file contents, which the viewer loads for syntax highlighting and context. */
function isContents(url: string): boolean {
  return /\/api\/trpc\/(?:pr|workingCopies)\.contents(?:\?|$)/.test(url);
}
