import type { Page } from "@playwright/test";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { expect, test } from "../support/server";

test.describe("Automatically reviewed files", () => {
  test("generated files count toward file completion", async ({ page, biff }) => {
    // Given root schema and lock files, root and nested history files, and one nested schema file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: changes(generatedPaths),
    });

    // When progress loads without saved review marks
    await openReview(page);

    // Then all four generated files are already complete
    await expect(page.getByRole("img", { name: "4 of 5 files reviewed" })).toBeVisible();
  });

  test("all hunks in the lockfile are reviewed automatically", async ({ page, biff }) => {
    // Given generated files followed by a nested schema file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: changes(generatedPaths),
    });
    // And the viewer has skipped to the nested schema file
    await openReview(page);

    // When the reader goes back to the lockfile
    await page.keyboard.press("h");

    // Then its changed hunk is already reviewed
    await expect(page.getByLabel("File reviewed", { exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("nested schema files still require review", async ({ page, biff }) => {
    // Given generated root files precede a nested schema file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: changes(generatedPaths),
    });

    // When the viewer chooses the first unreviewed hunk
    await openReview(page);

    // Then it skips the root files but keeps the nested file in the review
    await expect(page.getByLabel("Current file")).toHaveAttribute("title", "src/schema.graphql");
  });

  test("nested history hunks are reviewed automatically", async ({ page, biff }) => {
    // Given generated files followed by a nested schema file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: changes(generatedPaths),
    });
    // And the viewer has skipped to the nested schema file
    await openReview(page);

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

  test("overall working-copy progress advances when the remaining file is reviewed", async ({
    page,
    biff,
  }) => {
    // Given four generated files and one reviewable file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: changes(generatedPaths),
    });
    await openReview(page);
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

  test("the PR toolbar shows the same overall hunk counts", async ({ page, biff }) => {
    // Given the same changes in a PR with no saved review marks
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      title: "Generated files",
      files: changes(generatedPaths),
    });

    // When the PR opens
    await page.goto("/pr/example/repo/1");

    // Then its toolbar uses the same automatically reviewed hunk totals
    await expect(
      page.locator(".source-toolbar").getByRole("progressbar", { name: "Overall review progress" }),
    ).toHaveAttribute("aria-valuetext", "0 of 1 hunks reviewed");
  });
});

/** Root history, schema and lock files are generated; a nested schema file is not. */
const generatedPaths = [
  ".history.json",
  "src/.history.json",
  "schema.graphql",
  "yarn.lock",
  "src/schema.graphql",
];

/** A one-line change from `old value` to `new value` in each path. */
function changes(paths: string[]): Record<string, FileChange> {
  return Object.fromEntries(
    paths.map((path) => [path, { before: "old value\n", after: "new value\n" }]),
  );
}

/** Open the `fixture` working copy's review, and wait for its progress to load. */
async function openReview(page: Page): Promise<void> {
  await page.goto("/workspaces/fixture");
  await expect(page.getByRole("progressbar", { name: "Hunk review progress" })).toHaveAttribute(
    "aria-valuetext",
    "0 of 1 hunks reviewed",
  );
}
