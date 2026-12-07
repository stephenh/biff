import { expect, test } from "../support/server";
import { openScrollingReview, openDemoReview } from "../support/diffViewer";

test.describe("viewer", () => {
  // Each test builds its own context and fixture state, so tests can spread across workers and CI shards.
  test.describe.configure({ mode: "parallel" });
  // Keep layout assertions immediate; reduced motion is also a supported UI mode.
  test.use({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });

  test("a newly loaded review starts its code directly below the file picker", async ({
    page,
    biff,
  }) => {
    // Given a newly loaded working-copy review
    await openDemoReview(page, biff);
    // When its first file finishes rendering
    const code = await page.locator("diffs-container").boundingBox();
    const viewport = await page.locator("main").boundingBox();

    // Then only a small reading margin separates the viewport and code
    expect(Math.abs(code!.y - viewport!.y - 8)).toBeLessThan(1);
  });

  test("repeated j presses keep scrolling forward without restarting the animation", async ({
    page,
    biff,
  }) => {
    // Given a line at the lower edge of the follow region with motion enabled
    await page.clock.install();
    await openScrollingReview(page, biff);
    const samples = [await page.locator("main").evaluate((element) => element.scrollTop)];

    // When the reader keeps retargeting before the animation can finish
    for (let repeat = 0; repeat < 8; repeat++) {
      await page.keyboard.press("j");
      await page.clock.runFor(32);
      samples.push(await page.locator("main").evaluate((element) => element.scrollTop));
    }

    // Then repeats continue moving after the initial frame, whose sub-pixel
    // movement can round to zero in scrollTop.
    expect(
      samples.slice(2).every((top, index) => top > samples[index + 1]),
      JSON.stringify(samples),
    ).toBe(true);
  });

  test("smooth navigation settles on the latest line after reversing direction", async ({
    page,
    biff,
  }) => {
    // Given several downward steps still animating
    await page.clock.install();
    await openScrollingReview(page, biff);
    for (let repeat = 0; repeat < 8; repeat++) {
      await page.keyboard.press("j");
      await page.clock.runFor(16);
    }

    // When the reader reverses and releases the keys
    for (let repeat = 0; repeat < 3; repeat++) {
      await page.keyboard.press("k");
      await page.clock.runFor(16);
    }
    await page.clock.runFor(1200);
    const focused = await page.locator("[data-biff-focused]").boundingBox();
    const viewport = await page.locator("main").boundingBox();

    // Then the final line stays near the middle without being forced to its exact center
    expect(
      Math.abs(focused!.y + focused!.height / 2 - viewport!.y - viewport!.height / 2),
    ).toBeLessThanOrEqual(viewport!.height * 0.1 + 1);
  });

  test("manual scrolling cancels an unfinished keyboard animation", async ({ page, biff }) => {
    // Given a keyboard animation in flight
    await page.clock.install();
    await openScrollingReview(page, biff);
    await page.keyboard.press("j");
    await page.clock.runFor(16);

    // When wheel input takes over the reading position
    await page.locator("main").dispatchEvent("wheel", { deltaY: 80 });
    const manual = await page.locator("main").evaluate((element) => {
      element.scrollTop += 80;
      return element.scrollTop;
    });
    await page.clock.runFor(500);

    // Then the old keyboard target no longer pulls the viewport back
    expect(await page.locator("main").evaluate((element) => element.scrollTop)).toBe(manual);
  });

  test("small selection movements near the middle leave the text at rest", async ({
    page,
    biff,
  }) => {
    // Given a centered line with motion enabled
    await page.clock.install();
    await openScrollingReview(page, biff);
    const before = await page.locator("main").evaluate((element) => {
      element.scrollTop += element.clientHeight * 0.1;
      return element.scrollTop;
    });

    // When the reader takes one step within the comfortable reading region
    await page.keyboard.press("j");
    await page.clock.runFor(1200);

    // Then the viewport does not recenter that small movement
    expect(await page.locator("main").evaluate((element) => element.scrollTop)).toBe(before);
  });

  test("a single step beyond the follow region eases in gradually", async ({ page, biff }) => {
    // Given a line at the lower edge of the follow region
    await page.clock.install();
    await openScrollingReview(page, biff);
    const before = await page.locator("main").evaluate((element) => element.scrollTop);

    // When the reader takes one step and the first 96ms elapse
    await page.keyboard.press("j");
    await page.clock.runFor(96);

    // Then most of the line's movement is still ahead, rather than snapping into place
    expect(
      (await page.locator("main").evaluate((element) => element.scrollTop)) - before,
    ).toBeLessThan(12);
  });

  test("holding j rebuilds code only at native window boundaries", async ({ page, biff }) => {
    // Given a highlighted file whose code content is being observed for replacement
    await page.clock.install();
    await openScrollingReview(page, biff);
    await page.locator('[data-line] span[style*="color"]').first().waitFor();
    const mutations = await page.evaluateHandle(() => {
      let changes = 0;
      const observer = new MutationObserver((records) => {
        if (
          records.some(
            (record) =>
              record.type === "childList" &&
              record.target instanceof Element &&
              record.target.hasAttribute("data-content"),
          )
        )
          changes++;
      });
      observer.observe(document.querySelector("diffs-container")!.shadowRoot!, {
        childList: true,
        characterData: true,
        subtree: true,
      });
      return {
        stop() {
          observer.disconnect();
          return changes;
        },
      };
    });

    // When the cursor advances repeatedly through the same rendered file
    for (let repeat = 0; repeat < 20; repeat++) {
      await page.keyboard.press("j");
      await page.clock.runFor(32);
    }

    // Then twenty cursor steps require at most two native window replacements
    expect(await mutations.evaluate((tracker) => tracker.stop())).toBeLessThanOrEqual(2);
    await mutations.dispose();
  });

  test("cursor movement with unchanged nearby folds does not rebuild the renderer", async ({
    page,
    biff,
  }) => {
    // Given nearby deletions are open and the current native window is observed
    await openDemoReview(page, biff);
    await page.keyboard.press("d");
    const mutations = await page.evaluateHandle(() => {
      let changes = 0;
      const observer = new MutationObserver((records) => {
        if (
          records.some(
            (record) =>
              record.target instanceof Element && record.target.hasAttribute("data-content"),
          )
        )
          changes++;
      });
      observer.observe(document.querySelector("diffs-container")!.shadowRoot!, {
        childList: true,
        subtree: true,
      });
      return {
        stop() {
          observer.disconnect();
          return changes;
        },
      };
    });
    // When the cursor moves without changing the effective fold state
    await page.keyboard.press("j");
    await page.keyboard.press("k");
    // Then stable callbacks avoid replacing any source rows
    expect(await mutations.evaluate((tracker) => tracker.stop())).toBe(0);
    await mutations.dispose();
  });
});
