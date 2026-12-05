import type { Page } from "@playwright/test";
import { expect, test, type Biff } from "../support/server";

test.describe("Review position", () => {
  test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

  test("reload restores a selected line after its hunk and commit change", async ({
    page,
    biff,
  }) => {
    // Given an individual context line selected below the second hunk
    const lines = await openReview(page, biff);
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed470 = 470;" })
      .waitFor();
    await page.keyboard.press("j");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const value471 = 471;" })
      .waitFor();
    // And new edits change both the preceding diff indexes and the selected line's hunk identity
    lines.after[100] = "const earlierChange = 101;";
    lines.after[471 - 1] = "const replacement471 = 471;";
    await amend(biff, lines);

    // When the updated review is reloaded
    await page.reload();

    // Then selection follows the new-side line number, not the old hunk or code text
    await expect(page.locator("[data-biff-focused]")).toHaveText("const replacement471 = 471;");
  });

  test("reload reveals a selected line that is no longer in any hunk", async ({ page, biff }) => {
    // Given the second changed line was selected
    const lines = await openReview(page, biff);
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed470 = 470;" })
      .waitFor();
    // And that hunk disappears from the patch
    lines.after[469] = lines.before[469]!;
    await amend(biff, lines);

    // When the review is reloaded
    await page.reload();

    // Then omitted context is expanded to restore the same new-side line
    await expect(page.locator("[data-biff-focused]")).toHaveText("const value470 = 470;");
  });

  test("reload centers the restored source line", async ({ page, biff }) => {
    // Given a selected hunk far below the first hunk
    await openReview(page, biff);
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed470 = 470;" })
      .waitFor();

    // When the review is reloaded
    await page.reload();
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed470 = 470;" })
      .waitFor();

    // Then the restored row is visible in the middle of the reading surface
    await expect.poll(() => focusedCenterOffset(page)).toBeLessThan(2);
  });

  test("reload saves hydrated context using source numbers rather than renderer indexes", async ({
    page,
    biff,
  }) => {
    // Given expanded context around the second hunk
    await openReview(page, biff);
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed470 = 470;" })
      .waitFor();
    await page.keyboard.press("u");
    // And an unchanged line outside the original patch is selected with the mouse
    await page.locator('[data-content] > [data-line="465"]').click();
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const value465 = 465;" })
      .waitFor();

    // When the review is reloaded with context initially collapsed
    await page.reload();

    // Then the original source coordinate is restored
    await expect(page.locator("[data-biff-focused]")).toHaveText("const value465 = 465;");
  });

  test("reload preserves the old side of a selected deletion", async ({ page, biff }) => {
    // Given a deleted row selected with the mouse
    const lines = await openReview(page, biff);
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed470 = 470;" })
      .waitFor();
    await page.keyboard.press("d");
    await page
      .locator('[data-content] > [data-line="470"][data-line-type="change-deletion"]')
      .click();
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const value470 = 470;" })
      .waitFor();
    // And the old text changes while retaining its line number
    lines.before[469] = "const previous470 = 470;";
    await amend(biff, lines);

    // When the review is reloaded
    await page.reload();

    // Then the old-side line is selected and its deletion is visible
    await expect(page.locator("[data-biff-focused]")).toHaveText("const previous470 = 470;");
  });

  test("ordinary file navigation still starts at the first pending hunk", async ({
    page,
    biff,
  }) => {
    // Given a later line selected in the current file
    await openReview(page, biff);
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed470 = 470;" })
      .waitFor();

    // When the reader leaves the file and returns without reloading
    await page.keyboard.press("l");
    await page.getByLabel("Current file").filter({ hasText: "other.ts" }).waitFor();
    await page.keyboard.press("h");

    // Then file navigation does not revive the old reading cursor
    await expect(page.locator("[data-biff-focused]")).toHaveText("const changed11 = 11;");
  });

  test("a different comparison does not inherit the saved line", async ({ page, biff }) => {
    // Given a later line selected in the all-changes comparison
    await openReview(page, biff);
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed470 = 470;" })
      .waitFor();

    // When another comparison, the single revision rather than all changes, opens the same file
    await page.goto("/workspaces/fixture/f/costs.ts?rev=@");

    // Then that comparison starts normally instead of restoring unrelated coordinates
    await expect(page.locator("[data-biff-focused]")).toHaveText("const changed11 = 11;");
  });

  test("same-file Back retains its coordinate when expanded context collapses", async ({
    page,
    biff,
  }) => {
    // Given a reading coordinate near the second changed hunk
    await openReview(page, biff);
    await page.keyboard.press("n");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const changed470 = 470;" })
      .waitFor();
    await page.keyboard.press("j");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const value471 = 471;" })
      .waitFor();
    // And an accepted same-file search jump expands omitted source
    await page.keyboard.press("Control+f");
    await page.getByRole("textbox", { name: "Search files and symbols" }).fill("const value100 =");
    await page.locator(".search-result").first().click();
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "const value100 = 100;" })
      .waitFor();
    // When Back restores the origin and collapses the destination's expanded context
    await page.keyboard.press("ArrowLeft");
    await page
      .getByRole("main", { name: "Diff reading surface" })
      .locator('[data-content] > [data-line="471"]')
      .waitFor();
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    // Then duplicate native location events cannot reset selection to the first hunk
    await expect(page.locator("[data-biff-focused]")).toHaveText("const value471 = 471;");
  });
});

/** The old and new text of `src/costs.ts`, one entry per line. A test may change them before amending. */
interface CostLines {
  before: string[];
  after: string[];
}

/**
 * Open the `fixture` working copy's unbookmarked review of `src/costs.ts` and wait for its first hunk.
 *
 * The 600-line file changes lines 11 and 470, and `other.ts` follows it.
 */
async function openReview(page: Page, biff: Biff): Promise<CostLines> {
  const before = Array.from(
    { length: 600 },
    (_, index) => `const value${index + 1} = ${index + 1};`,
  );
  const after = [...before];
  after[10] = "const changed11 = 11;";
  after[469] = "const changed470 = 470;";
  const lines = { before, after };
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Position fixture",
    files: files(lines),
  });
  await page.goto("/workspaces/fixture/f/costs.ts?bookmark=&changes=all");
  await page.locator("[data-biff-focused]").filter({ hasText: "const changed11 = 11;" }).waitFor();
  return lines;
}

/** Amend the working copy's change to `lines`. Like an amend in jj, this gives the change a new commit. */
async function amend(biff: Biff, lines: CostLines): Promise<void> {
  await biff.fakes.workingCopies.update.mutate({ id: "fixture", files: files(lines) });
}

/** The change's files: `src/costs.ts` from `lines`, and a one-line change in `other.ts`. */
function files(lines: CostLines) {
  return {
    "src/costs.ts": {
      before: `${lines.before.join("\n")}\n`,
      after: `${lines.after.join("\n")}\n`,
    },
    "other.ts": { before: "old\n", after: "new\n" },
  };
}

/** Measure the selected row against the viewport, independent of virtual row indexes. */
async function focusedCenterOffset(page: Page): Promise<number> {
  return page.evaluate(() => {
    const viewport = document.querySelector<HTMLElement>('main[aria-label="Diff reading surface"]');
    const row = viewport
      ?.querySelector("diffs-container")
      ?.shadowRoot?.querySelector("[data-biff-focused]");
    if (!viewport || !row) return Infinity;
    const bounds = row.getBoundingClientRect();
    return Math.abs(
      bounds.top +
        bounds.height / 2 -
        viewport.getBoundingClientRect().top -
        viewport.clientHeight / 2,
    );
  });
}
