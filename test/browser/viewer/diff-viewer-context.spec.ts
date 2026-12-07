import { expect, test } from "../support/server";
import { openLongContext, rowHeights } from "../support/diffViewer";

test.describe("viewer", () => {
  // Each test builds its own context and fixture state, so tests can spread across workers and CI shards.
  test.describe.configure({ mode: "parallel" });
  // Keep layout assertions immediate; reduced motion is also a supported UI mode.
  test.use({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });

  test("u reveals nearby unmodified lines without opening deletions", async ({ page, biff }) => {
    // Given collapsed context around the first hunk
    await page.clock.install();
    await openLongContext(page, biff);
    await page.locator("main").focus();
    await page.mouse.move(0, 0);

    // When context is toggled open
    await page.keyboard.press("u");

    // Then context is readable while deleted blocks stay collapsed
    await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toBeVisible();
    expect(
      await rowHeights(page.locator('[data-content] > [data-deletion-fold="deletion:42"]')),
    ).toEqual([10]);
  });

  test("Shift+U restores collapsed context when released", async ({ page, biff }) => {
    // Given collapsed unmodified lines
    await page.clock.install();
    await openLongContext(page, biff);
    await page.locator("main").focus();
    await page.mouse.move(0, 0);

    // When a temporary peek ends
    await page.keyboard.down("Shift");
    await page.keyboard.down("U");
    await page.keyboard.up("U");
    await page.keyboard.up("Shift");

    // Then the omitted middle context is hidden again, while surrounding context stays visible
    await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toHaveCount(0);
    await expect
      .poll(() => rowHeights(page.locator('[data-line][data-line-type="context"]').first()))
      .toEqual([35]);
  });

  test("u recenters the selected line after expanding context", async ({ page, biff }) => {
    // Given collapsed context and an off-center selected hunk
    await page.clock.install();
    await openLongContext(page, biff);
    await page.locator("main").focus();
    await page.mouse.move(0, 0);
    await page.keyboard.press("n");
    await page.locator("main").evaluate((element) => {
      element.scrollTop += 40;
    });
    const focused = page.locator("[data-biff-focused]");

    // When nearby context expands
    await page.keyboard.press("u");
    await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toBeVisible();

    // Then the selected line returns to the viewport center, allowing one pixel of scroll rounding
    const line = (await focused.boundingBox())!;
    const viewport = (await page.locator("main").boundingBox())!;
    expect(
      Math.abs(line.y + line.height / 2 - viewport.y - viewport.height / 2),
    ).toBeLessThanOrEqual(1);
  });

  test("holding Shift+U reveals context immediately", async ({ page, biff }) => {
    // Given collapsed unmodified lines
    await page.clock.install();
    await openLongContext(page, biff);
    await page.locator("main").focus();
    await page.mouse.move(0, 0);

    // When the reader holds Shift+U
    await page.keyboard.down("Shift");
    await page.keyboard.down("U");

    // Then the previously omitted middle context is readable
    await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toBeVisible();
  });

  test("u toggles expanded context closed again", async ({ page, biff }) => {
    // Given context expanded with u
    await page.clock.install();
    await openLongContext(page, biff);
    await page.locator("main").focus();
    await page.mouse.move(0, 0);
    await page.keyboard.press("u");

    // When u is pressed again
    await page.keyboard.press("u");

    // Then only the middle context returns to its native collapsed section
    await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toHaveCount(0);
  });

  test("the first u keeps the clicked line selected after context loads", async ({
    page,
    biff,
  }) => {
    // Given a selected context line after an omitted section
    await page.clock.install();
    await openLongContext(page, biff);
    await page.locator("[data-line]").filter({ hasText: "context 39" }).click();

    // When the first expansion loads full file contents and renumbers renderer rows
    await page.keyboard.press("u");
    await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toBeVisible();

    // Then the clicked file line remains selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("context 39");
  });
});
