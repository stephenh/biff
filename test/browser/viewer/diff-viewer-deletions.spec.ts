import { expect, test } from "../support/server";
import { openFixtureReview, openDemoReview, rowHeights } from "../support/diffViewer";

test.describe("viewer", () => {
  // Each test builds its own context and fixture state, so tests can spread across workers and CI shards.
  test.describe.configure({ mode: "parallel" });
  // Keep layout assertions immediate; reduced motion is also a supported UI mode.
  test.use({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });

  test("a quick pass over a deletion never expands it", async ({ page, biff }) => {
    // Given a collapsed block of two deleted lines
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-deletion-fold="deletion:8"]');

    // When the pointer leaves before the 50ms delay has elapsed
    await rows.first().hover();
    await page.clock.runFor(49);
    await page.mouse.move(0, 0);
    await page.clock.runFor(100);

    // Then the entire block stays a single 10px strip
    expect(await rowHeights(rows)).toEqual([10]);
  });

  test("hover expansion waits the full 50ms", async ({ page, biff }) => {
    // Given a collapsed block of two deleted lines
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-deletion-fold="deletion:8"]');

    // When the pointer remains over the strip for only 49ms
    await rows.first().hover();
    await page.clock.runFor(49);

    // Then the code is still collapsed
    expect(await rowHeights(rows)).toEqual([10]);
  });

  test("a deliberate hover reveals every deleted row at the normal text size", async ({
    page,
    biff,
  }) => {
    // Given a collapsed block of two deleted lines
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-deletion-fold="deletion:8"]');

    // When the pointer stays for 50ms
    await rows.first().hover();
    await page.clock.runFor(50);

    // Then both rows expand with the same typography as new code
    expect(await rowHeights(rows)).toEqual([35, 35]);
    expect(
      await rows.evaluateAll((elements) =>
        elements.map((element) => getComputedStyle(element).fontSize),
      ),
    ).toEqual(["22px", "22px"]);
  });

  test("moving away collapses the whole revealed block", async ({ page, biff }) => {
    // Given an expanded deletion block
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-deletion-fold="deletion:8"]');
    await rows.first().hover();
    await page.clock.runFor(50);

    // When the pointer moves into the header
    await page.mouse.move(0, 0);

    // Then the block returns to one thin strip
    expect(await rowHeights(rows)).toEqual([10]);
  });

  test("keyboard focus reveals old code without a hover delay", async ({ page, biff }) => {
    // Given a collapsed deletion block
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-deletion-fold="deletion:8"]');

    // When a keyboard user focuses its strip
    await page.getByRole("button", { name: "2 deleted lines", exact: true }).focus();

    // Then the whole block is immediately readable
    expect(await rowHeights(rows)).toEqual([35, 35]);
  });

  test("Settings can keep all deleted lines expanded", async ({ page, biff }) => {
    // Given collapsed deleted lines
    await openDemoReview(page, biff);
    const deletions = page.locator('[data-content] > [data-line-type="change-deletion"]');

    // When the reader disables collapsing
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByLabel("Collapse deleted lines").uncheck();
    await page.keyboard.press("Escape");

    // Then every deleted row is readable without hovering
    expect(await rowHeights(deletions)).toEqual([35, 35, 35, 35]);
  });

  test("selecting a hovered deletion keeps its block expanded", async ({ page, biff }) => {
    // Given a two-line deletion block
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-deletion-fold="deletion:8"]');

    // When the pointer expands the block and the reader clicks its first line
    await rows.first().hover();
    await page.clock.runFor(50);
    await expect(rows.first()).toHaveAttribute("data-line", "8");
    await rows.first().click();

    // Then selection preserves the expanded code under the mouse
    expect(await page.locator("[data-biff-focused]").getAttribute("data-line-index")).toBe("8,7");
    expect(await rowHeights(rows)).toEqual([35, 35]);
  });

  test("tapping d leaves nearby deleted blocks open", async ({ page, biff }) => {
    // Given collapsed deletions around the selected line
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-line-type="change-deletion"]');

    // When d is tapped and released
    await page.keyboard.press("d");

    // Then nearby deletions remain readable after release
    expect(await rowHeights(rows)).toEqual([35, 35, 35, 35]);
  });

  test("tapping d again closes the toggled blocks", async ({ page, biff }) => {
    // Given deletions latched open by a tap
    await openDemoReview(page, biff);
    await page.keyboard.press("d");

    // When d is tapped again
    await page.keyboard.press("d");

    // Then the deleted blocks return to thin strips
    expect(await rowHeights(page.locator("[data-content] > [data-host-fold-collapsed]"))).toEqual([
      10, 10, 10,
    ]);
  });

  test("holding Shift+D reveals deletions immediately", async ({ page, biff }) => {
    // Given collapsed deletions
    await openDemoReview(page, biff);
    // When the reader presses and holds Shift+D
    await page.keyboard.down("Shift");
    await page.keyboard.down("D");
    await page.clock.runFor(300);

    // Then nearby old code is readable during the hold
    expect(
      await rowHeights(page.locator('[data-content] > [data-line-type="change-deletion"]')),
    ).toEqual([35, 35, 35, 35]);
  });

  test("releasing Shift+D restores collapsed deletions", async ({ page, biff }) => {
    // Given a temporary Shift+D peek
    await openDemoReview(page, biff);
    await page.keyboard.down("Shift");
    await page.keyboard.down("D");
    await page.clock.runFor(300);

    // When the reader releases D
    await page.keyboard.up("D");

    // Then the original collapsed state returns
    expect(await rowHeights(page.locator("[data-content] > [data-host-fold-collapsed]"))).toEqual([
      10, 10, 10,
    ]);
  });

  test("holding Shift+D preserves a previously latched-open state", async ({ page, biff }) => {
    // Given deletions already latched open
    await openDemoReview(page, biff);
    await page.keyboard.press("d");

    // When the reader holds Shift+D and releases it
    await page.keyboard.down("Shift");
    await page.keyboard.down("D");
    await page.clock.runFor(300);
    await page.keyboard.up("D");

    // Then the toggle remains open
    expect(
      await rowHeights(page.locator('[data-content] > [data-line-type="change-deletion"]')),
    ).toEqual([35, 35, 35, 35]);
  });

  test("losing window focus cancels a temporary deletion peek", async ({ page, biff }) => {
    // Given a held deletion peek
    await openDemoReview(page, biff);
    await page.keyboard.down("Shift");
    await page.keyboard.down("D");
    await page.clock.runFor(300);

    // When the window loses focus before keyup
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));

    // Then temporary deletions close
    expect(await rowHeights(page.locator("[data-content] > [data-host-fold-collapsed]"))).toEqual([
      10, 10, 10,
    ]);
  });

  test("d reveals only the current block and three blocks on each side", async ({ page, biff }) => {
    // Given nine replacement blocks separated by unchanged lines
    await page.clock.install();
    const body = Array.from(
      { length: 9 },
      (_, index) => `-const old${index} = 0;\n+const new${index} = 0;\n const keep${index} = 1;`,
    ).join("\n");
    const patch = `diff --git a/nearby.ts b/nearby.ts\n--- a/nearby.ts\n+++ b/nearby.ts\n@@ -1,18 +1,18 @@\n${body}\n`;
    // Native virtual rendering is frame-driven, including the first mounted window.
    await page.clock.resume();
    await openFixtureReview(page, biff, patch);
    // And the cursor is on the middle replacement
    for (let index = 0; index < 4; index++) await page.keyboard.press("n");

    // When nearby deletions are opened and the cursor enters the middle deletion
    await page.keyboard.press("d");
    await page.keyboard.press("k");

    // Then the farthest block on each side stays collapsed
    expect(
      await rowHeights(
        page.locator(
          '[data-content] > :is([data-line-type="change-deletion"], [data-host-fold-collapsed])',
        ),
      ),
    ).toEqual([10, 35, 35, 35, 35, 35, 35, 35, 10]);
  });

  test("changing files clears the deletion toggle and opens code near the picker", async ({
    page,
    biff,
  }) => {
    // Given deletions latched open in reviews.ts
    await openDemoReview(page, biff);
    await page.keyboard.press("d");

    // When the reader opens the next file
    await page.keyboard.press("l");
    await page.locator("[data-biff-focused]").waitFor({ state: "visible" });

    // Then the new file uses collapsed deletions and starts near the picker
    expect(await page.locator('[data-content] > [data-line-type="change-deletion"]').count()).toBe(
      0,
    );
    await expect
      .poll(async () => {
        const code = await page.locator("diffs-container").boundingBox();
        const viewport = await page.locator("main").boundingBox();
        return code && viewport ? Math.abs(code.y - viewport.y - 8) : Infinity;
      })
      .toBeLessThan(2);
  });

  test("plain d stays toggled regardless of how long it is held", async ({ page, biff }) => {
    // Given collapsed deletions
    await openDemoReview(page, biff);
    // When plain d is held, including auto-repeat, and released
    await page.keyboard.down("d");
    await page.clock.runFor(1000);
    await page.keyboard.down("d");
    await page.keyboard.up("d");

    // Then the toggle remains open
    expect(
      await rowHeights(page.locator('[data-content] > [data-line-type="change-deletion"]')),
    ).toEqual([35, 35, 35, 35]);
  });

  test("opening nearby deletions preserves an off-center selected line", async ({ page, biff }) => {
    // Given the second hunk with the selection manually scrolled off-center
    await openDemoReview(page, biff);
    await page.keyboard.press("n");
    await page.locator("main").evaluate((element) => {
      element.scrollTop += 80;
    });
    const focused = page.locator("[data-biff-focused]");
    const before = await focused.boundingBox();

    // When deletions above and below it expand
    await page.keyboard.press("d");

    // Then the selected line stays at exactly the same screen height
    const after = await focused.boundingBox();
    expect(Math.abs(after!.y - before!.y)).toBeLessThan(1);
  });

  test("closing nearby deletions preserves an off-center selected line", async ({ page, biff }) => {
    // Given expanded deletions around an off-center selected line
    await openDemoReview(page, biff);
    await page.keyboard.press("n");
    await page.keyboard.press("d");
    await page.locator("main").evaluate((element) => {
      element.scrollTop += 80;
    });
    const focused = page.locator("[data-biff-focused]");
    const before = await focused.boundingBox();

    // When the deletions collapse
    await page.keyboard.press("d");

    // Then the selected line stays at exactly the same screen height
    const after = await focused.boundingBox();
    expect(Math.abs(after!.y - before!.y)).toBeLessThan(1);
  });

  test("hover expansion above the selection keeps that line anchored", async ({ page, biff }) => {
    // Given focus on the second hunk
    await openDemoReview(page, biff);
    await page.keyboard.press("n");
    const focused = page.locator("[data-biff-focused]");
    const before = await focused.boundingBox();

    // When the deletion directly above it expands on hover
    await page.locator('[data-content] > [data-deletion-fold="deletion:8"]').first().hover();
    await page.clock.runFor(50);

    // Then only surrounding content moves
    const after = await focused.boundingBox();
    expect(Math.abs(after!.y - before!.y)).toBeLessThan(1);
  });

  test("clicking expanded deleted code keeps its screen position", async ({ page, biff }) => {
    // Given a deletion expanded under the pointer
    await openDemoReview(page, biff);
    const row = page.locator('[data-content] > [data-deletion-fold="deletion:8"]').first();
    await row.hover();
    await page.clock.runFor(50);
    const before = await row.boundingBox();

    // When the reader selects it
    await row.click();

    // Then selecting it does not collapse and reopen the surrounding layout
    expect(Math.abs((await row.boundingBox())!.y - before!.y)).toBeLessThan(1);
  });
});
