import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import {
  localReviewFixture,
  fakeApi,
  prReviewFixture,
  type ApiHandlers,
} from "../fixtures/fakeApi";

test.describe("Automatically reviewed files", () => {
  let browser: Browser;
  let page: Page;
  let api: ApiHandlers;
  let patch: string;

  test.beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    });
  });
  test.afterAll(async () => {
    await browser.close();
  });
  test.afterEach(async () => {
    await page.close();
  });
  test.beforeEach(async () => {
    page = await browser.newPage({ baseURL: "http://127.0.0.1:5173" });
    const workspace = { id: "fixture", name: "fixture", path: "/fixture" };
    const revision = {
      commit_id: "a".repeat(40),
      change_id: "qwerty",
      description: "Generated files",
    };
    patch = [
      ".history.json",
      "src/.history.json",
      "schema.graphql",
      "yarn.lock",
      "src/schema.graphql",
    ]
      .map(
        (path) =>
          `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old value\n+new value\n`,
      )
      .join("");
    await page.route("**/api/**", (route) => route.fulfill({ json: [] }));
    api = await fakeApi(page, {
      "workspaces.review": () => localReviewFixture({ workspace, selected: revision, patch }),
    });
    await page.goto("/workspaces/fixture");
    await expect(page.getByRole("progressbar", { name: "Hunk review progress" })).toHaveAttribute(
      "aria-valuetext",
      "0 of 1 hunks reviewed",
    );
  });

  test("generated files count toward file completion", async () => {
    // Given root schema/lock files, root and nested history files, and one ordinary file
    // When progress loads without saved review marks
    // Then all four generated files are already complete
    await expect(page.getByRole("img", { name: "4 of 5 files reviewed" })).toBeVisible();
  });

  test("all hunks in the lockfile are reviewed automatically", async () => {
    // Given the viewer has skipped to the ordinary file
    // When the reader goes back to the lockfile
    await page.keyboard.press("h");

    // Then its changed hunk is already reviewed
    await expect(page.getByLabel("File reviewed", { exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("nested schema files still require review", async () => {
    // Given generated root files precede a nested schema file
    // When the viewer chooses the first unreviewed hunk
    // Then it skips the root files but keeps the nested file in the review
    await expect(page.getByLabel("Current file")).toHaveAttribute("title", "src/schema.graphql");
  });

  test("nested history hunks are reviewed automatically", async () => {
    // Given the viewer has skipped to the ordinary file
    // When the reader navigates back to the nested history file
    await page.keyboard.press("h");
    await page.keyboard.press("h");
    await page.keyboard.press("h");

    // Then its changed hunk is already reviewed
    await expect(page.getByLabel("File reviewed", { exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("overall working-copy progress advances when the remaining file is reviewed", async () => {
    // Given four excluded generated hunks and one reviewable hunk
    await expect(
      page.getByRole("progressbar", { name: "Overall review progress" }),
    ).toHaveAttribute("aria-valuetext", "0 of 1 hunks reviewed");

    // When the reader marks the remaining file reviewed
    await page.getByLabel("File reviewed", { exact: true }).click();

    // Then the shared toolbar reports all hunks complete
    await expect(
      page.locator(".source-toolbar").getByRole("progressbar", { name: "Overall review progress" }),
    ).toHaveAttribute("aria-valuetext", "1 of 1 hunks reviewed");
  });

  test("the PR toolbar shows the same overall hunk counts", async () => {
    // Given the same diff in a PR with no saved review marks
    api["pr.review"] = () =>
      prReviewFixture({
        pr: {
          title: "Generated files",
          user: { login: "reader" },
          head: { sha: "a".repeat(40) },
          base: { sha: "b".repeat(40) },
        },
        patch,
      });

    // When the PR opens
    await page.goto("/pr/example/repo/1");

    // Then its toolbar uses the same automatically reviewed hunk totals
    await expect(
      page.locator(".source-toolbar").getByRole("progressbar", { name: "Overall review progress" }),
    ).toHaveAttribute("aria-valuetext", "0 of 1 hunks reviewed");
  });
});
