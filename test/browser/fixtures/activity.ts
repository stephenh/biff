import type { Locator, Page } from "@playwright/test";

/**
 * The Activity button a reader can see and use, by its accessible name such as "Activity: Saved".
 *
 * A modal dialog makes the rest of the page inert, but Playwright's role queries still match the shell's
 * Activity button behind it. So while a modal is open this is the dialog's own Activity button; otherwise
 * it is the shell's. Without this, a wait for "Activity: Saved" fails strict mode whenever both buttons
 * happen to show the same state.
 */
export function activity(page: Page, name: string | RegExp): Locator {
  const reachable = page.locator(
    "dialog:modal .activity-toggle, :root:not(:has(dialog:modal)) .activity-toggle",
  );
  return reachable.and(
    page.getByRole("button", typeof name === "string" ? { name, exact: true } : { name }),
  );
}

/** The shell's Activity button, for state that belongs to the page behind an open modal dialog. */
export function shellActivity(page: Page, name: string | RegExp): Locator {
  return page
    .locator(".activity-toggle:not(dialog *)")
    .and(page.getByRole("button", typeof name === "string" ? { name, exact: true } : { name }));
}
