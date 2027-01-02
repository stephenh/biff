import { readFileSync } from "node:fs";
import { filesFromPatch } from "../../fakes/FakeWorkingCopyProvider";
import { expect, test, type Biff } from "../support/server";

test.describe("Shell navigation", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("working-copy reviews reclaim the global header row", async ({ page, biff }) => {
    // Given a working-copy review
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    // When its compact navigation mounts
    await page.getByRole("button", { name: "Biff menu", exact: true }).waitFor();
    // Then the review toolbar starts at the top of the window
    await expect.poll(async () => (await page.locator(".source-toolbar").boundingBox())?.y).toBe(0);
  });

  test("pull-request reviews also use compact navigation", async ({ page, biff }) => {
    // Given a pull-request URL
    await createPullRequest(biff);
    // When the review opens
    await page.goto("/pr/example/repo/22");
    await page.locator("[data-biff-focused]").waitFor();
    // Then the Biff menu is part of its toolbar
    await expect(
      page.locator(".source-toolbar").getByRole("button", { name: "Biff menu", exact: true }),
    ).toBeVisible();
  });

  test("the menu exposes every global destination", async ({ page, biff }) => {
    // Given a working-copy review
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    // When Biff navigation opens
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    // Then the original destination labels remain available
    await expect(
      page.getByRole("navigation", { name: "Main navigation" }).getByRole("link"),
    ).toHaveText(["My PRs", "Needs Review", "Working Copies"]);
  });

  test("Escape dismisses the menu and restores focus", async ({ page, biff }) => {
    // Given an open Biff menu
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    // When the reader presses Escape
    await page.keyboard.press("Escape");
    // Then the trigger receives keyboard focus
    await expect(page.getByRole("button", { name: "Biff menu", exact: true })).toBeFocused();
  });

  test("Settings replaces the menu rather than leaving stacked popovers", async ({
    page,
    biff,
  }) => {
    // Given an open Biff menu
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    // When reading settings open
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("dialog", { name: "Settings", exact: true }).waitFor();
    // Then only the settings popover remains open
    await expect(page.locator(":popover-open")).toHaveAttribute("id", "reading-settings");
  });

  test("menu navigation restores the dashboard header", async ({ page, biff }) => {
    // Given an open Biff menu in a review
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    // When the reader chooses My PRs
    await page.getByRole("link", { name: "My PRs", exact: true }).click();
    // Then the full dashboard navigation is available without another menu
    await expect(
      page.locator(".shell-header").getByRole("navigation", { name: "Main navigation" }),
    ).toBeVisible();
  });

  test("global review shortcuts still leave the compact view", async ({ page, biff }) => {
    // Given a review with keyboard focus in the diff
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    // When the reader uses the go-to-working-copies shortcut
    await page.keyboard.press("g");
    await page.keyboard.press("w");
    // Then the working copies dashboard opens
    await expect(page).toHaveURL("/workspaces");
  });

  test("Activity remains accessible with the Biff menu closed", async ({ page, biff }) => {
    // Given a working-copy review
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    // When compact navigation mounts with its menu closed
    await page.getByRole("button", { name: "Biff menu", exact: true }).waitFor();
    // Then activity feedback stays in the toolbar
    await expect(page.locator(".review-navigation > .activity-slot > button")).toBeVisible();
  });

  test("dashboard and review headers have exactly the same height", async ({ page, biff }) => {
    // Given the dashboard header height
    await createWorkingCopy(biff);
    await createPullRequest(biff);
    await page.goto("/workspaces");
    const height = (await page.locator(".shell-header").boundingBox())!.height;
    // When a pull-request review opens
    await page.goto("/pr/example/repo/22");
    await page.locator("[data-biff-focused]").waitFor();
    // Then its toolbar occupies exactly the same vertical space
    expect((await page.locator(".source-toolbar").boundingBox())!.height).toBe(height);
  });

  test("the Biff wordmark stays in the same position after opening a review", async ({
    page,
    biff,
  }) => {
    // Given the dashboard wordmark position
    await createWorkingCopy(biff);
    await page.goto("/workspaces");
    const brand = await page.locator(".brand").boundingBox();
    // When a working-copy review opens
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    // Then the shared wordmark keeps its top-left position
    expect(await page.locator(".brand").boundingBox()).toMatchObject({
      x: brand!.x,
      y: brand!.y,
      height: brand!.height,
    });
  });

  test("the cloud stays in exactly the same place after opening a review", async ({
    page,
    biff,
  }) => {
    // Given the dashboard activity position
    await createWorkingCopy(biff);
    await createPullRequest(biff);
    await page.goto("/workspaces");
    const cloud = await page.locator(".shell-nav > .activity-slot").boundingBox();
    // When a pull-request review opens
    await page.goto("/pr/example/repo/22");
    await page.locator("[data-biff-focused]").waitFor();
    // Then the cloud keeps its full bounding box
    expect(await page.locator(".review-navigation > .activity-slot").boundingBox()).toEqual(cloud);
  });

  test("review controls end with comments, navigation, help and activity", async ({
    page,
    biff,
  }) => {
    // Given an open pull-request review
    await createPullRequest(biff);
    await page.goto("/pr/example/repo/22");
    await page.locator("[data-biff-focused]").waitFor();
    // When the toolbar controls are read in document order
    const buttons = page.locator(
      ".source-toolbar .review-toolbar-actions > button, .review-navigation button:visible",
    );
    // Then help and activity follow Review comments; the Biff wordmark opens the menu instead
    await expect
      .poll(() =>
        buttons.evaluateAll((elements) =>
          elements.map(
            (element) =>
              element.getAttribute("aria-label")?.split(":")[0] ?? element.textContent?.trim(),
          ),
        ),
      )
      .toEqual(["Review comments", "Keyboard shortcuts", "Activity"]);
  });
  test("Biff declares its SVG favicon on every application page", async ({ page }) => {
    // Given the PR dashboard
    await page.goto("/prs");

    // When the browser looks for a tab icon
    const icon = page.locator('link[rel="icon"][type="image/svg+xml"]');

    // Then it uses the self-contained outlined brand mark
    await expect(icon).toHaveAttribute("href", "/favicon.svg");
  });

  test("the review's Biff wordmark opens the Biff menu", async ({ page, biff }) => {
    // Given a working-copy review
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    // When the reader clicks the wordmark
    await page.locator(".source-toolbar > .brand").click();
    // Then the Biff menu opens
    await expect(page.getByRole("dialog", { name: "Biff", exact: true })).toBeVisible();
  });
});

test.describe("Shell navigation on a touch screen", () => {
  test.use({ viewport: { width: 744, height: 1133 }, hasTouch: true, isMobile: true });

  test("the reload button reloads a review", async ({ page, biff }) => {
    // Given an open review
    await createPullRequest(biff);
    await page.goto("/pr/example/repo/22");
    await page.locator("[data-biff-focused]").waitFor();
    // When the reader taps Reload
    const reload = page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame());
    await page.getByRole("button", { name: "Reload Biff" }).tap();
    await reload;
    // Then the same review opens again
    await expect(page.locator("[data-biff-focused]")).toBeVisible();
  });

  test("the header hides the button for keyboard shortcuts", async ({ page, biff }) => {
    // Given a PR, on a touch screen
    await createPullRequest(biff);
    // When the reader opens its review
    await page.goto("/pr/example/repo/22");
    await page.locator("[data-biff-focused]").waitFor();
    // Then the header hides its ? button
    await expect(page.locator(".page-shortcuts .shortcuts-toggle")).toBeHidden();
  });

  for (const path of ["/pr/example/repo/22", "/prs"])
    test(`pressing ? on an attached keyboard lists the shortcuts of ${path}`, async ({
      page,
      biff,
    }) => {
      // Given an open page on a touch screen
      await createPullRequest(biff);
      await page.goto(path);
      await page.getByRole("button", { name: "Reload Biff" }).waitFor();
      // When the reader presses ? on a keyboard
      await page.keyboard.press("?");
      // Then the whole list of shortcuts is on screen
      const list = page.getByRole("list", { name: "Available keyboard shortcuts" });
      await expect(list).toBeInViewport({ ratio: 1 });
      // And the reader can see the list. If its anchor had `visibility: hidden`, the browser would
      // hide the list too. Playwright would still report the list as visible, but couldn't tap it.
      await list.tap({ trial: true });
    });

  test("the reload button shows on a dashboard", async ({ page }) => {
    // Given a touch screen
    // When the reader opens My PRs
    await page.goto("/prs");
    // Then the reload button is on screen
    await expect(page.getByRole("button", { name: "Reload Biff" })).toBeInViewport({ ratio: 1 });
  });
});

/** The demo diff's three files: `src/reviews.ts`, `src/schema/review.graphql` and `src/settings.json`. */
const demoFiles = filesFromPatch(
  readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8"),
);

/** Register the `fixture` working copy, whose change edits the demo files. */
async function createWorkingCopy(biff: Biff): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({ id: "fixture", files: demoFiles });
}

/** Open PR 22, which has a long title and changes the demo files. */
async function createPullRequest(biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias: "example/repo/22",
    title: "A pull request with a reasonably long title",
    files: demoFiles,
  });
}
