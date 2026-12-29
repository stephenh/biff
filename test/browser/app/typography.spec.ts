import { openLongContext } from "../support/diffViewer";
import { expect, test, type Biff } from "../support/server";

test.describe("Typography", () => {
  test("default code fonts load without Google Fonts access", async ({ page, biff }) => {
    // Given third-party font services are unavailable
    await createPullRequest(biff);
    await page.route("https://fonts.googleapis.com/**", (route) => route.abort());
    await page.route("https://fonts.gstatic.com/**", (route) => route.abort());
    // When the default code font is requested
    await page.goto("/pr/example/repo/1");
    const loadedFaces = await page.evaluate(
      async () =>
        (await document.fonts.load('400 22px "IBM Plex Mono"', "const review = 123;")).length,
    );
    // Then the bundled font is available rather than silently falling back
    expect(loadedFaces).toBeGreaterThan(0);
  });

  test("review summaries use the discussion prose scale", async ({ page, biff }) => {
    // Given an open PR overview
    await createPullRequest(biff);
    await page.goto("/pr/example/repo/1");
    // When the summary composer appears
    await page.locator(".pr-title-button").click();
    // Then summary text uses the same readable size as discussion text
    await expect(page.getByRole("combobox", { name: "Review summary", exact: true })).toHaveCSS(
      "font-size",
      "16px",
    );
  });

  test("review summaries use the prose family rather than the diff font", async ({
    page,
    biff,
  }) => {
    // Given an open PR overview
    await createPullRequest(biff);
    await page.goto("/pr/example/repo/1");
    // When the summary composer appears
    await page.locator(".pr-title-button").click();
    // Then writing and reading a review share the established sans-serif face
    await expect(page.getByRole("combobox", { name: "Review summary", exact: true })).toHaveCSS(
      "font-family",
      '"Geist Variable", system-ui, sans-serif',
    );
  });

  test("long dialog titles do not squeeze the header controls together", async ({ page, biff }) => {
    // Given a PR overview on a narrow display
    await createPullRequest(biff);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/pr/example/repo/1");
    // When the title must wrap beside its actions
    await page.locator(".pr-title-button").click();
    const gap = await page
      .locator(".review-dialog > .modal-header > .modal-header-actions")
      .evaluate((actions) => {
        const activity = actions.querySelector(".activity-slot")!.getBoundingClientRect();
        const help = actions.querySelector(":scope > .shortcut-help")!.getBoundingClientRect();
        return help.left - activity.right;
      });
    // Then activity and keyboard help remain distinct targets
    expect(gap).toBeGreaterThanOrEqual(8);
  });

  test("Geist Mono loads without third-party font services", async ({ page, biff }) => {
    // Given third-party font services are unavailable
    await createPullRequest(biff);
    await page.route("https://fonts.googleapis.com/**", (route) => route.abort());
    await page.route("https://fonts.gstatic.com/**", (route) => route.abort());
    // When the reader selects Geist Mono
    await page.goto("/pr/example/repo/1");
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByLabel("Code font", { exact: true }).selectOption({ label: "Geist Mono" });
    const loadedFaces = await page.evaluate(
      async () =>
        (await document.fonts.load('400 22px "Geist Mono Variable"', "const review = 123;")).length,
    );
    // Then the bundled face is available rather than silently falling back
    expect(loadedFaces).toBeGreaterThan(0);
  });

  test("inline Markdown code follows the selected code font", async ({ page, biff }) => {
    // Given a PR description containing inline code
    await createPullRequest(biff);
    await page.goto("/pr/example/repo/1");
    // When the reader changes the code font and opens the description
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByLabel("Code font", { exact: true }).selectOption("JetBrains Mono");
    await page.getByRole("button", { name: "Close settings", exact: true }).click();
    await page.locator(".pr-title-button").click();
    // Then inline code uses the preference rather than a separate UI font
    await expect(page.locator(".markdown-body p code")).toHaveCSS(
      "font-family",
      '"JetBrains Mono", monospace',
    );
  });

  test("Markdown code blocks follow the selected code font", async ({ page, biff }) => {
    // Given a PR description containing a fenced code block
    await createPullRequest(biff);
    await page.goto("/pr/example/repo/1");
    // When the reader changes the code font and opens the description
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByLabel("Code font", { exact: true }).selectOption("JetBrains Mono");
    await page.getByRole("button", { name: "Close settings", exact: true }).click();
    await page.locator(".pr-title-button").click();
    // Then block code uses the same font as the diff
    await expect(page.locator(".markdown-body pre code")).toHaveCSS(
      "font-family",
      '"JetBrains Mono", monospace',
    );
  });

  test("code outside Markdown updates with the code font preference", async ({ page }) => {
    // Given the working-copies page with its inline CLI instructions
    await page.goto("/workspaces");
    // When the reader changes the code font without reloading
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByLabel("Code font", { exact: true }).selectOption("Monaspace Argon");
    // Then ordinary inline code follows the same preference
    await expect(page.locator("code").filter({ hasText: "biff" })).toHaveCSS(
      "font-family",
      '"Monaspace Argon", monospace',
    );
  });
  test("the current filename is fifty percent larger than neighboring filenames", async ({
    page,
    biff,
  }) => {
    // Given a review with a current file and neighboring files
    const change = { before: "old value\n", after: "new value\n" };
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": change, "second.ts": change, "third.ts": change },
    });
    await page.goto("/workspaces/fixture");
    await page.locator(".current-file-name").waitFor();

    // When comparing the rendered filename sizes
    const currentSize = await page
      .locator(".current-file-name")
      .evaluate((name) => parseFloat(getComputedStyle(name).fontSize));
    const neighborSize = await page
      .locator(".file-neighbor")
      .first()
      .evaluate((name) => parseFloat(getComputedStyle(name).fontSize));

    // Then the reading file stands out without enlarging its neighbors
    expect(currentSize / neighborSize).toBe(1.5);
  });

  test("line numbers are smaller than the code", async ({ page, biff }) => {
    // Given the default code size of 22px
    await createPullRequest(biff);
    // When a review opens
    await page.goto("/pr/example/repo/1");
    // Then its line numbers are 60% of that size
    await expect(page.locator("[data-line-number-content]").last()).toHaveCSS(
      "font-size",
      "13.2px",
    );
  });

  test("a line number is centered beside code that fits on one row", async ({ page, biff }) => {
    // Given a line of code that fits on one row
    await createPullRequest(biff);
    // When its review opens
    await page.goto("/pr/example/repo/1");
    const code = (await page.locator("[data-content] > [data-line]").last().boundingBox())!;
    const number = (await page.locator("[data-line-number-content]").last().boundingBox())!;
    // Then the middle of the number is level with the middle of the code
    expect(number.y + number.height / 2).toBeCloseTo(code.y + code.height / 2, 0);
  });

  test("the unmodified lines label is as small as a comment preview", async ({ page, biff }) => {
    // Given a review whose hunks have unmodified lines between them
    await page.clock.install();
    // When the review opens
    await openLongContext(page, biff);
    // Then the label is 12px, like a comment preview, rather than the 22px of the code
    await expect(
      page.locator("[data-gutter] [data-unmodified-lines]").filter({ visible: true }),
    ).toHaveCSS("font-size", "12px");
  });
});

/** Open PR 1, whose description has inline code and a code block, and which changes `example.ts`. */
async function createPullRequest(biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias: "example/repo/1",
    title: "Keep review discussion readable",
    body: "Review `descriptions` and comments share a comfortable reading scale.\n\n```ts\nconst review = 123;\n```",
    files: { "example.ts": { before: "old value\n", after: "new value\n" } },
  });
}
