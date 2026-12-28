import type { Page } from "@playwright/test";
import { oneChange, requestMyReview, syncInbox } from "../support/inbox";
import { expect, test } from "../support/server";

test.describe("reload-notice", () => {
  test("asks the reader to reload when a script can't load", async ({ page, biff }) => {
    // Given a PR to review
    await requestMyReview(biff, 1, "First PR", { files: oneChange });
    await syncInbox(biff);
    // And a tab that opened the inbox before a deploy
    await page.goto("/needs-review");
    await removeAssets(page);
    // When the reader opens the PR
    await page.getByRole("link", { name: "First PR" }).click();
    // Then Biff asks them to reload
    await expect(page.getByRole("alert")).toContainText("Biff may have been updated");
  });

  test("shows the diff after the reader reloads", async ({ page, biff }) => {
    // Given a PR whose syntax highlighter couldn't load
    await requestMyReview(biff, 1, "First PR", { files: oneChange });
    await syncInbox(biff);
    await page.goto("/needs-review");
    await removeAssets(page);
    await page.getByRole("link", { name: "First PR" }).click();
    const reload = page.getByRole("alert").getByRole("button", { name: "Reload" });
    await reload.waitFor();
    // And the new release's scripts are available
    await page.unrouteAll();
    // When the reader reloads
    await reload.click();
    // Then the diff appears
    await expect(page.locator("[data-biff-focused]")).toBeVisible();
  });
});

/** Make the page's later script requests fail, as if a deploy had replaced those scripts. */
async function removeAssets(page: Page): Promise<void> {
  // Ask the real server for a missing name, so the page gets the same answer as after a deploy.
  await page.route("**/assets/*.js", (route) =>
    route.continue({ url: new URL("/assets/replaced.js", route.request().url()).href }),
  );
}
