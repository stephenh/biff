import { expect, test } from "../support/server";

test.describe("title", () => {
  test("a narrow window keeps a working copy's title on screen", async ({ page, biff }) => {
    // Given a window as narrow as an iPad mini in portrait
    await page.setViewportSize({ width: 744, height: 1133 });
    // And a working copy with a long name
    await biff.fakes.workingCopies.create.mutate({
      id: "a-working-copy-with-a-long-name",
      files: { "a.ts": { after: "y;\n" } },
    });
    // When its review opens
    await page.goto("/workspaces/a-working-copy-with-a-long-name");
    await page.locator("[data-biff-focused]").waitFor();
    // Then its title is on screen
    await expect(page.locator(".review-title-select")).toBeInViewport({ ratio: 1 });
    // And the row below the title stays inside the header
    const header = (await page.locator(".source-toolbar").boundingBox())!;
    const row = (await page.locator(".review-metadata").boundingBox())!;
    expect(row.y + row.height).toBeLessThanOrEqual(header.y + header.height);
  });
});
