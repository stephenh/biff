import type { Page } from "@playwright/test";
import { expect, test } from "../support/server";

test.describe("home-screen", () => {
  test("the desktop pages install an app that opens My PRs", async ({ page }) => {
    // Given a reader on a desktop page
    await page.goto("/workspaces");
    // When the browser reads the app to install
    const manifest = await readManifest(page);
    // Then the app opens My PRs
    expect(manifest.start_url).toBe("/prs");
    // And every Biff page belongs to it, so the browser's toolbar stays hidden
    expect(manifest.scope).toBe("/");
  });

  test("the mobile pages install an app that opens the agent reviews", async ({ page }) => {
    // Given a reader on the mobile page
    await page.goto("/mobile");
    // When the browser reads the app to install
    const manifest = await readManifest(page);
    // Then the app opens the agent reviews
    expect(manifest.start_url).toBe("/mobile");
  });

  test("moving from a mobile page to a desktop page changes the app to install", async ({
    page,
  }) => {
    // Given a reader on the mobile page
    await page.goto("/mobile");
    // When they follow its link to the desktop view
    await page.getByRole("link", { name: "Open full Biff" }).click();
    await page.waitForURL("/workspaces");
    // Then the app opens My PRs
    await expect.poll(async () => (await readManifest(page)).start_url).toBe("/prs");
  });
});

/** Load the manifest that the page links to. A page must link to exactly one. */
async function readManifest(page: Page): Promise<{ start_url: string; scope: string }> {
  const href = await page.locator('head > link[rel="manifest"]').getAttribute("href");
  return (await page.request.get(href!)).json();
}
