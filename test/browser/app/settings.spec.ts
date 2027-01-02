import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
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

  test("review help preserves the case of shortcut keys", async ({ page, biff }) => {
    // Given the first file of a review
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader opens help
    await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();

    // Then the reader can see what holding D does without hovering
    const row = page.getByRole("listitem").filter({ hasText: "Hold to peek at deleted lines" });
    await expect(row.locator("kbd")).toHaveText("D");
  });

  test("the file picker lists its navigation shortcuts", async ({ page, biff }) => {
    // Given an open review
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader opens the file picker and clicks its help button
    await page.keyboard.press("Control+p");
    await page
      .getByRole("dialog", { name: "Go to file" })
      .getByRole("button", { name: "Keyboard shortcuts", exact: true })
      .click();

    // Then the picker lists its own navigation keys
    await expect(
      page
        .getByRole("dialog", { name: "Go to file" })
        .locator(".shortcut-list")
        .getByText("↓", { exact: true }),
    ).toBeVisible();
  });

  test("review help fills two columns on wide screens", async ({ page, biff }) => {
    // Given a review with at least 20 shortcuts on a wide screen
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader opens help
    await page.keyboard.press("?");

    // Then the reader can follow the shortcut order down one column and then the other
    expect(await shortcutColumnCount(page)).toEqual(2);
  });

  test("review help stays in one column on narrow screens", async ({ page, biff }) => {
    // Given a review on a narrow screen
    await page.setViewportSize({ width: 768, height: 900 });
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader opens help
    await page.keyboard.press("?");

    // Then the list stays in one column
    expect(await shortcutColumnCount(page)).toEqual(1);
  });

  test("readers can scroll to the last shortcut on a short screen", async ({ page, biff }) => {
    // Given a review with more shortcuts than fit on screen
    await page.setViewportSize({ width: 1024, height: 400 });
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader opens help and scrolls to the end
    await page.keyboard.press("?");
    const last = page
      .getByRole("list", { name: "Available keyboard shortcuts" })
      .getByRole("listitem")
      .last();
    await expect(last).not.toBeInViewport();
    await last.scrollIntoViewIfNeeded();

    // Then the entire last row is visible
    await expect(last).toBeInViewport({ ratio: 1 });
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

  test("pressing ? opens help only in the active modal", async ({ page, biff }) => {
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
    await expect(dialog.locator(".shortcut-list").getByText("↓", { exact: true })).toBeVisible();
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

  test("Escape removes focus from the shortcut list", async ({ page, biff }) => {
    // Given a reader focused on the list to scroll through help
    await createWorkingCopy(biff);
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("?");
    const list = page.locator(".page-shortcuts .shortcut-list");
    await list.focus();
    // When the reader dismisses help
    await page.keyboard.press("Escape");
    // Then the hidden list no longer holds focus
    await expect(list).not.toBeFocused();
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
});

/** Count each column change in reading order so alternating left and right fails the test. */
async function shortcutColumnCount(page: Page): Promise<number> {
  const list = page.getByRole("list", { name: "Available keyboard shortcuts" });
  return list.evaluate((element) => {
    const positions = Array.from(element.children, (row) => row.getBoundingClientRect().left);
    return positions.filter((left, index) => left !== positions[index - 1]).length;
  });
}

/** Reading settings live in the compact Biff menu during a review. */
async function openSettings(page: Page) {
  await page.getByRole("button", { name: "Biff menu", exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
}

/** The demo diff's three files: `src/reviews.ts`, `src/schema/review.graphql` and `src/settings.json`. */
const demoFiles = filesFromPatch(
  readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8"),
);

/** Register the `fixture` working copy, whose change edits the demo files. */
async function createWorkingCopy(biff: Biff): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({ id: "fixture", files: demoFiles });
}
