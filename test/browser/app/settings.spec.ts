import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type { ReviewTimings } from "../../../src/client/viewer/diffMetrics";
import { filesFromPatch } from "../../fakes/FakeWorkingCopyProvider";
import { readingDefaults } from "../../../src/shared/preferences";
import { expect, test, type Biff } from "../support/server";

test.describe("Settings", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("the code font setting survives reload", async ({ page, biff }) => {
    // Given a working-copy review and the top-navigation settings
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await openSettings(page);

    // When the reader changes the code font, then reloads
    await page.getByLabel("Code font", { exact: true }).selectOption("Monaspace Argon");
    await page.reload();
    const row = page.locator("[data-line]").first();

    // Then the code retains the chosen typography
    await expect(row).toHaveCSS("font-family", '"Monaspace Argon", monospace');
  });

  test("open settings suspend review navigation shortcuts", async ({ page, biff }) => {
    // Given the first file in a review
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();

    // When a navigation shortcut is pressed while settings are open
    await openSettings(page);
    await page.keyboard.press("l");
    await page.keyboard.press("Escape");

    // Then the selected file has not changed
    await expect(page.getByLabel("Current file", { exact: true })).toHaveText("reviews.ts");
  });

  test("the code text size setting survives reload", async ({ page, biff }) => {
    // Given a working-copy review and the top-navigation settings
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await openSettings(page);

    // When the reader changes the text size, then reloads
    await page.getByLabel("Text size", { exact: true }).fill("28");
    await page.reload();

    // Then the code retains the chosen size
    await expect(page.locator("[data-line]").first()).toHaveCSS("font-size", "28px");
  });

  test("the deleted-lines preference survives reload", async ({ page, biff }) => {
    // Given a review with collapsed deleted lines
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await openSettings(page);

    // When the reader disables collapsing and reloads
    await page.getByLabel("Collapse deleted lines", { exact: true }).uncheck();
    await page.reload();
    await openSettings(page);

    // Then Settings retains the expanded-lines preference
    await expect(page.getByLabel("Collapse deleted lines", { exact: true })).not.toBeChecked();
  });

  test("review hints explain case-sensitive shortcuts on hover", async ({ page, biff }) => {
    // Given the first file of a review
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader hovers over the uppercase deletion shortcut
    await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
    await page.getByRole("button", { name: "D shortcut", exact: true }).hover();

    // Then the hint explains the hold behavior
    await expect(page.getByRole("tooltip")).toHaveText("DHold to peek at deleted lines");
  });

  test("file picker shows its own shortcuts while page hints are suspended", async ({
    page,
    biff,
  }) => {
    // Given an open review
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();

    // When the file picker opens
    await page.keyboard.press("Control+p");
    await page
      .getByRole("dialog", { name: "Go to file" })
      .getByRole("button", { name: "Keyboard shortcuts", exact: true })
      .click();

    // Then its compact strip describes result navigation
    await expect(
      page
        .getByRole("dialog", { name: "Go to file" })
        .getByRole("button", { name: "↓ shortcut", exact: true }),
    ).toBeVisible();
  });

  test("shortcut hints are available to keyboard focus", async ({ page, biff }) => {
    // Given an open review
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader focuses a shortcut hint
    await page.keyboard.press("?");
    await page.getByRole("button", { name: "j shortcut", exact: true }).focus();

    // Then its description is visible without a pointer
    await expect(page.getByRole("tooltip")).toHaveText("jNext line");
  });

  test("modal shortcuts start collapsed", async ({ page, biff }) => {
    // Given a review
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();

    // When the picker opens
    await page.keyboard.press("Control+p");

    // Then its help is collapsed
    await expect(
      page
        .getByRole("dialog", { name: "Go to file" })
        .getByRole("button", { name: "Keyboard shortcuts", exact: true }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  test("question mark toggles only the active modal's help", async ({ page, biff }) => {
    // Given a picker with focus outside its search input
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Control+p");
    const dialog = page.getByRole("dialog", { name: "Go to file" });
    await dialog.getByRole("button", { name: "Close file picker", exact: true }).focus();

    // When the reader requests help
    await page.keyboard.press("?");

    // Then only modal help is expanded
    await expect(page.locator('.shortcuts-toggle[aria-expanded="true"]')).toHaveCount(1);
    await expect(dialog.getByRole("button", { name: "↓ shortcut", exact: true })).toBeVisible();
  });

  test("question marks in modal inputs remain text", async ({ page, biff }) => {
    // Given a picker focused on its query
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Control+p");

    // When the reader types a question mark
    await page.keyboard.type("?");

    // Then the input receives it without expanding help
    await expect(page.getByRole("combobox", { name: "Search files" })).toHaveValue("?");
    await expect(
      page
        .getByRole("dialog", { name: "Go to file" })
        .getByRole("button", { name: "Keyboard shortcuts", exact: true }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  test("settings has an explicit close control", async ({ page, biff }) => {
    // Given open settings with its help expanded
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await openSettings(page);
    const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
    await dialog.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();

    // When the reader closes settings with X
    await dialog.getByRole("button", { name: "Close settings", exact: true }).click();

    // Then the popover is dismissed
    await expect(dialog).not.toBeVisible();
  });

  test("reopened popovers reset their shortcut disclosure", async ({ page, biff }) => {
    // Given settings whose help was expanded and dismissed
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await openSettings(page);
    const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
    await dialog.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
    await dialog.getByRole("button", { name: "Close settings", exact: true }).click();

    // When settings reopens
    await openSettings(page);

    // Then help starts collapsed again
    await expect(
      dialog.getByRole("button", { name: "Keyboard shortcuts", exact: true }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  test("diff navigation works after clicking page shortcut help", async ({ page, biff }) => {
    // Given focus moved from the diff to the page help button
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();

    // When the reader resumes line navigation
    await page.keyboard.press("j");

    // Then the diff takes focus without a separate click or Escape
    await expect(
      page.getByRole("main", { name: "Diff reading surface", exact: true }),
    ).toBeFocused();
  });

  test("file picker navigation works from its help button", async ({ page, biff }) => {
    // Given a file picker with focus on its header help
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Control+p");
    const dialog = page.getByRole("dialog", { name: "Go to file", exact: true });
    await dialog.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();

    // When the reader moves to the next file without returning to search
    await page.keyboard.press("j");

    // Then the next result is selected within the picker rather than the background diff
    await expect(dialog.getByRole("option", { selected: true })).toHaveAttribute("id", /-1$/);
  });

  test("contenteditable fields retain navigation keys as text", async ({ page, biff }) => {
    // Given a rich-text editor inside the reading surface
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    await page
      .getByRole("main", { name: "Diff reading surface", exact: true })
      .evaluate((surface) => {
        const editor = document.createElement("div");
        editor.contentEditable = "true";
        editor.setAttribute("aria-label", "Rich-text draft");
        editor.setAttribute("role", "textbox");
        surface.append(editor);
        editor.focus();
      });

    // When the reader types navigation keys
    await page.keyboard.type("jk");

    // Then the editor receives text rather than navigating the diff
    await expect(page.getByRole("textbox", { name: "Rich-text draft", exact: true })).toHaveText(
      "jk",
    );
  });

  test("Geist Mono can be selected and survives reload", async ({ page, biff }) => {
    // Given a working-copy review with the default code font
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await openSettings(page);
    // When the reader selects Geist Mono and reloads
    await page.getByLabel("Code font", { exact: true }).selectOption({ label: "Geist Mono" });
    await page.reload();
    // Then the diff uses the bundled variable font family
    await expect(page.locator("[data-line]").first()).toHaveCSS(
      "font-family",
      '"Geist Mono Variable", monospace',
    );
  });

  test("Escape collapses page shortcut help and unfocuses its toggle", async ({ page, biff }) => {
    // Given page shortcut help opened by mouse
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    const help = page.getByRole("button", { name: "Keyboard shortcuts", exact: true });
    await help.click();
    // When the reader dismisses help
    await page.keyboard.press("Escape");
    // Then help is collapsed without leaving focus on its toggle
    await expect(help).toHaveAttribute("aria-expanded", "false");
    await expect(help).not.toBeFocused();
  });

  test("Escape removes focus from a shortcut hint when dismissing help", async ({ page, biff }) => {
    // Given keyboard-opened help with a focused shortcut hint
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("?");
    const hint = page.getByRole("button", { name: "j shortcut", exact: true, includeHidden: true });
    await hint.focus();
    // When the reader dismisses help
    await page.keyboard.press("Escape");
    // Then the hidden hint no longer holds focus or keeps its tooltip visible
    await expect(hint).not.toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
  });

  test("Escape dismisses shortcut help without closing its native dialog", async ({
    page,
    biff,
  }) => {
    // Given a file picker with expanded shortcut help
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Control+p");
    const dialog = page.getByRole("dialog", { name: "Go to file", exact: true });
    const help = dialog.getByRole("button", { name: "Keyboard shortcuts", exact: true });
    await help.click();
    // When the reader dismisses help
    await page.keyboard.press("Escape");
    // Then only help is dismissed, leaving the picker open and its toggle unfocused
    await expect(help).toHaveAttribute("aria-expanded", "false");
    await expect(help).not.toBeFocused();
    await expect(dialog).toBeVisible();
  });

  test("Escape dismisses shortcut help before its native popover", async ({ page, biff }) => {
    // Given settings with expanded shortcut help
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await openSettings(page);
    const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
    const help = dialog.getByRole("button", { name: "Keyboard shortcuts", exact: true });
    await help.click();
    // When the reader dismisses help
    await page.keyboard.press("Escape");
    // Then settings remains open with collapsed help and an unfocused toggle
    await expect(help).toHaveAttribute("aria-expanded", "false");
    await expect(help).not.toBeFocused();
    await expect(dialog).toBeVisible();
  });

  test("Escape dismisses shortcut help before a search panel's key handler", async ({
    page,
    biff,
  }) => {
    // Given review-wide search with expanded shortcut help
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Control+f");
    const dialog = page.getByRole("dialog", { name: "Find in review", exact: true });
    const help = dialog.getByRole("button", { name: "Keyboard shortcuts", exact: true });
    await help.click();
    // When the reader dismisses help
    await page.keyboard.press("Escape");
    // Then search remains open with collapsed help and an unfocused toggle
    await expect(help).toHaveAttribute("aria-expanded", "false");
    await expect(help).not.toBeFocused();
    await expect(dialog).toBeVisible();
  });

  test("Escape still dismisses the dialog after shortcut help has closed", async ({
    page,
    biff,
  }) => {
    // Given a file picker whose shortcut help was dismissed
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Control+p");
    const dialog = page.getByRole("dialog", { name: "Go to file", exact: true });
    await dialog.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
    await page.keyboard.press("Escape");
    // When the reader presses Escape again
    await page.keyboard.press("Escape");
    // Then normal dialog dismissal is preserved
    await expect(dialog).not.toBeVisible();
  });

  test("a fresh browser uses the configured reading size", async ({ page, biff }) => {
    // Given a review without saved browser settings
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    // When the reader opens settings
    await openSettings(page);
    // Then the text size starts at the configured default
    await expect(page.getByLabel("Text size", { exact: true })).toHaveValue(
      String(readingDefaults.size),
    );
  });

  test("a fresh browser uses the configured code font", async ({ page, biff }) => {
    // Given a review without saved browser settings
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    // When the reader opens settings
    await openSettings(page);
    // Then the code font starts at the configured default
    await expect(page.getByLabel("Code font", { exact: true })).toHaveValue(readingDefaults.font);
  });
  test("settings exposes local review and file timing diagnostics", async ({ page, biff }) => {
    // Given a fully rendered review
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();

    // When opening the local timing snapshot
    await openSettings(page);
    await page.getByRole("button", { name: "Diff performance", exact: true }).click();

    // Then review totals and file phases can be inspected without a console
    await expect(page.getByRole("dialog", { name: "Diff performance", exact: true })).toHaveText(
      /Review phase totals[\s\S]*review preparation[\s\S]*DOM post-processing[\s\S]*Slowest file phases/,
    );
  });

  test("timing reports distinguish parsed files from files actually rendered", async ({
    page,
    biff,
  }) => {
    // Given the three-file demo with only its first file visited
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();

    // When inspecting the timing snapshot
    await openSettings(page);
    await page.getByRole("button", { name: "Diff performance", exact: true }).click();

    // Then the report does not imply all files have been rendered
    await expect(page.getByRole("dialog", { name: "Diff performance", exact: true })).toHaveText(
      /1 \/ 3 files rendered in retained samples/,
    );
  });

  test("timing exports include the measured hunk result and its coordinates", async ({
    page,
    biff,
  }) => {
    // Given a reformatted replacement rendered in the browser
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "file.ts": { before: "call(oldArgument);\n", after: "call(\n  newArgument\n);\n" } },
    });
    await page.goto("/workspaces/fixture");
    await page.locator('[data-line-type="change-addition"] [data-diff-span]').first().waitFor();

    // When downloading the local diagnostic snapshot
    await openSettings(page);
    await page.getByRole("button", { name: "Diff performance", exact: true }).click();
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export JSON", exact: true }).click();
    const download = await downloading;
    const report: { reviews: ReviewTimings[] } = JSON.parse(
      readFileSync((await download.path())!, "utf8"),
    );

    // Then section/hunk attribution and the fallback outcome survive export
    expect(
      report.reviews.at(-1)?.samples.find((sample) => sample.phase === "block word comparison"),
    ).toMatchObject({ file: "file.ts", section: 0, hunk: 0, outcome: "highlighted" });
  });
});

/** Reading settings live in the compact Biff menu during a review. */
async function openSettings(page: Page) {
  await page.getByRole("button", { name: "Biff menu", exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
}

/** The demo diff's three files: `src/reviews.ts`, `schema/review.graphql` and `settings.json`. */
const demoFiles = filesFromPatch(
  readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8"),
);

/** Register the `fixture` working copy, whose change edits the demo files. */
async function createWorkingCopy(biff: Biff): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({ id: "fixture", files: demoFiles });
}
