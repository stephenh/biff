import { expect, test } from "../support/server";
import { openDemoReview } from "../support/diffViewer";

test.describe("viewer", () => {
  // Each test builds its own context and fixture state, so tests can spread across workers and CI shards.
  test.describe.configure({ mode: "parallel" });
  // Keep layout assertions immediate; reduced motion is also a supported UI mode.
  test.use({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });

  test("n scrolls to the next hunk within the same file", async ({ page, biff }) => {
    // Given the first of four review stops in one @@ section
    await openDemoReview(page, biff);

    // When the reader moves forward one hunk
    await page.keyboard.press("n");

    // Then the second hunk in reviews.ts is selected and visually centered
    expect(await page.getByLabel("Current file").textContent()).toBe("reviews.ts");
    const hunk = page.locator("[data-line][data-biff-focused]");
    await hunk.waitFor({ state: "attached" });
    const viewport = await page.locator("main").boundingBox();
    const bounds = await hunk.boundingBox();
    expect(await hunk.getAttribute("data-line-index")).toBe("10,7");
    expect(
      Math.abs(bounds!.y + bounds!.height / 2 - viewport!.y - viewport!.height / 2),
    ).toBeLessThan(2);
  });

  test("n crosses the last hunk into the next file", async ({ page, biff }) => {
    // Given the demo's first file at its fourth and final hunk
    await openDemoReview(page, biff);
    await page.keyboard.press("n");
    await page.keyboard.press("n");
    await page.keyboard.press("n");

    // When the reader advances again
    await page.keyboard.press("n");

    // Then the next file opens at its first hunk
    expect(await page.getByLabel("Current file").textContent()).toBe("review.graphql");
    await expect(page.locator("[data-biff-focused]")).toHaveText("status: ReviewStatus!");
  });

  test("p crosses the first hunk into the previous file's last hunk", async ({ page, biff }) => {
    // Given the demo's second file at its first hunk
    await openDemoReview(page, biff);
    await page.keyboard.press("l");

    // When the reader moves backward one hunk
    await page.keyboard.press("p");

    // Then the previous file opens at its last hunk
    expect(await page.getByLabel("Current file").textContent()).toBe("reviews.ts");
    await expect(page.locator("[data-biff-focused]")).toHaveText(
      "/** Keep the active review visible when its position changes. */",
    );
  });

  test("l skips remaining hunks and opens the next file", async ({ page, biff }) => {
    // Given the demo's first file still at its first hunk
    await openDemoReview(page, biff);

    // When the reader requests the next file
    await page.keyboard.press("l");

    // Then the next file opens at its first hunk
    expect(await page.getByLabel("Current file").textContent()).toBe("review.graphql");
    await expect(page.locator("[data-biff-focused]")).toHaveText("status: ReviewStatus!");
  });

  test("h opens the previous file at its first hunk", async ({ page, biff }) => {
    // Given the demo's second file
    await openDemoReview(page, biff);
    await page.keyboard.press("l");

    // When the reader requests the previous file
    await page.keyboard.press("h");

    // Then the previous file opens at its first hunk
    expect(await page.getByLabel("Current file").textContent()).toBe("reviews.ts");
    await expect(page.locator("[data-biff-focused]")).toHaveText("const PAGE_SIZE = 50;");
  });

  test("p centers the first hunk even near the beginning of a file", async ({ page, biff }) => {
    // Given the second hunk in reviews.ts
    await openDemoReview(page, biff);
    await page.keyboard.press("n");

    // When the reader navigates backward
    await page.keyboard.press("p");

    // Then the first added line is centered, not clamped to the viewport top
    const line = await page.locator("[data-biff-focused]").boundingBox();
    const viewport = await page.locator("main").boundingBox();
    expect(Math.abs(line!.y + line!.height / 2 - viewport!.y - viewport!.height / 2)).toBeLessThan(
      2,
    );
  });

  test("the last hunk can be centered near the end of a file", async ({ page, biff }) => {
    // Given the third hunk in reviews.ts
    await openDemoReview(page, biff);
    await page.keyboard.press("n");
    await page.keyboard.press("n");

    // When the reader navigates to its final hunk
    await page.keyboard.press("n");

    // Then the final hunk is centered rather than clamped to the viewport bottom
    const line = await page.locator('[data-biff-focused][data-line="18"]').boundingBox();
    const viewport = await page.locator("main").boundingBox();
    expect(Math.abs(line!.y + line!.height / 2 - viewport!.y - viewport!.height / 2)).toBeLessThan(
      2,
    );
  });
});
