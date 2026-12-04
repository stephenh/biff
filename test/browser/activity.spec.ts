import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { inboxQueue } from "./inbox-fixture";
import { holdUntil, fakeApi, type ApiHandlers } from "./fixtures/fakeApi";
import { activity } from "./fixtures/activity";

test.describe("Activity", () => {
  let browser: Browser;
  let page: Page;
  let api: ApiHandlers;
  test.beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    });
  });
  test.afterAll(async () => {
    await browser.close();
  });
  test.beforeEach(async () => {
    page = await browser.newPage({ baseURL: "http://127.0.0.1:5173" });
    api = await fakeApi(page);
  });
  test.afterEach(async () => {
    await page.close();
  });

  test("successful reads return to idle without claiming a save", async () => {
    // Given a held initial working-copy lookup
    const held = Promise.withResolvers<void>();
    holdUntil(api, "workspaces.list", held.promise);
    await page.goto("/workspaces");
    const indicator = page.locator(".shell-nav > .activity-slot");
    await expect(indicator).toHaveAttribute("data-activity-state", "loading");

    // When the read completes
    held.resolve();

    // Then completion is idle, not a saved-write receipt
    await expect(indicator).toHaveAttribute("data-activity-state", "idle");
  });

  test("a refresh leaves its loaded content available", async () => {
    // Given working copies already loaded and a held refresh
    const held = Promise.withResolvers<void>();
    let hold = false;
    api["workspaces.list"] = async () => {
      if (hold) await held.promise;
      return [{ id: "fixture", name: "Fixture", path: "/fixture" }];
    };
    await page.goto("/workspaces");
    await page.getByRole("link", { name: "Fixture", exact: true }).waitFor();
    hold = true;

    try {
      // When the reader refreshes the list
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await activity(page, "Activity: Loading (1)").waitFor();

      // Then the previous snapshot remains usable
      await expect(page.getByRole("link", { name: "Fixture", exact: true })).toBeVisible();
    } finally {
      held.resolve();
    }
  });

  test("a foreground failure after navigation retains a working retry", async () => {
    // Given a held registration request
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let fail = true;
    const saved: string[] = [];
    api["workspaces.add"] = async (input) => {
      started.resolve();
      await held.promise;
      if (fail) throw new Error("Registration unavailable");
      saved.push(input.path);
      return { id: "fixture", name: "fixture", path: input.path };
    };
    await page.goto("/workspaces");
    await page.getByRole("textbox", { name: "Working copy path", exact: true }).fill("/fixture");
    await page.getByRole("button", { name: "Add working copy", exact: true }).click();
    await started.promise;
    // And the request fails after the owner unmounts
    await page.getByRole("link", { name: "My PRs", exact: true }).click();
    held.resolve();
    await activity(page, "Activity: 1 operation needs attention").click();
    await page.getByText("Registration unavailable", { exact: true }).waitFor();
    fail = false;

    // When the reader retries from the shell
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the original path is persisted despite its form having unmounted
    await expect.poll(() => saved).toEqual(["/fixture"]);
  });

  test("routine inbox polls do not animate the activity slot", async () => {
    // Given an inbox whose initial snapshot has loaded
    let polls = 0;
    api["inbox.queue"] = () => {
      polls++;
      return inboxQueue([]);
    };
    await page.goto("/prs");
    const indicator = page.locator(".shell-nav > .activity-slot");
    await expect(indicator).toHaveAttribute("data-activity-state", "idle");

    // When another routine snapshot is fetched
    await expect.poll(() => polls).toBeGreaterThan(1);

    // Then background polling stays quiet
    await expect(indicator).toHaveAttribute("data-activity-state", "idle");
  });
});
