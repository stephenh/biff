import type { Page } from "@playwright/test";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { activity } from "../fixtures/activity";
import { failRequests, holdRequests, type ProcedureInput } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Progress saves", () => {
  test("Space advances to the next file while its approval is held", async ({ page, biff }) => {
    // Given a working copy that changes two files
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    // And saves of the first file are held
    const held = await holdRequests(page, "review.saveApprovals", savesFile("first.ts"));
    await openReview(page);

    // When the reader completes the first file's only hunk
    await page.keyboard.press("Space");

    // Then navigation has already advanced before the save finishes
    await expect(page.getByLabel("Current file")).toHaveAttribute("title", "second.ts");
    await held.waitForHeld(1);
    await held.release();
  });

  test("file completion is checked before the save finishes", async ({ page, biff }) => {
    // Given a working copy that changes two files
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    // And saves of the first file are held
    const held = await holdRequests(page, "review.saveApprovals", savesFile("first.ts"));
    await openReview(page);

    // When marking the file reviewed
    await page.getByLabel("File reviewed", { exact: true }).click();

    // Then its progress toggle immediately reflects the pending hunk approvals
    await expect(page.getByLabel("File reviewed", { exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await held.waitForHeld(1);
    await held.release();
  });

  test("a rapid reversal saves after the held approval", async ({ page, biff }) => {
    // Given a working copy that changes two files
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    // And the first file's approval is held
    const held = await holdRequests(page, "review.saveApprovals", savesFile("first.ts"));
    await openReview(page);
    await page.getByLabel("File reviewed", { exact: true }).click();

    // When it is cleared before that request completes
    await page.getByLabel("File reviewed", { exact: true }).click();
    await held.waitForHeld(2);
    await held.release();
    await expect(activity(page, "Activity: Saved")).toBeVisible();

    // Then the server holds no approvals
    expect(await approvedHunks(biff)).toEqual([]);
  });

  test("another file can save while the first file is held", async ({ page, biff }) => {
    // Given a working copy that changes two files
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    // And a held save on the first file
    const held = await holdRequests(page, "review.saveApprovals", savesFile("first.ts"));
    await openReview(page);
    await page.keyboard.press("Space");
    await expect(page.getByLabel("Current file")).toHaveAttribute("title", "second.ts");

    // When the next file is completed
    await page.keyboard.press("Space");

    // Then the server saved its approval independently of the first file
    await expect.poll(() => approvedHunks(biff)).toEqual(["second.ts:1"]);
    await held.waitForHeld(1);
    await held.release();
  });

  test("failure rolls back the progress toggle and Retry replays the approval", async ({
    page,
    biff,
  }) => {
    // Given a working copy that changes two files
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    // And saving progress fails
    const failing = await failRequests(page, "review.saveApprovals", "Progress unavailable");
    await openReview(page);
    await page.getByLabel("File reviewed", { exact: true }).click();
    await activity(page, "Activity: 1 operation needs attention").click();
    await expect(page.getByText("Progress unavailable", { exact: false })).toBeVisible();
    await expect(page.getByLabel("File reviewed", { exact: true })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    // And the server recovers
    await failing.stop();

    // When the reader retries the saved intent
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the server saved the original hunk approval
    await expect.poll(() => approvedHunks(biff)).toEqual(["first.ts:1"]);
  });

  test("pending progress and Retry survive leaving the review", async ({ page, biff }) => {
    // Given a working copy that changes two files
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    // And a held save followed by SPA navigation away from the viewer
    const held = await holdRequests(page, "review.saveApprovals", savesFile("first.ts"));
    await openReview(page);
    await page.getByLabel("File reviewed", { exact: true }).click();
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page.getByRole("link", { name: "Working Copies", exact: true }).click();
    // And the save fails after the viewer unmounts
    await held.waitForHeld(1);
    await held.fail("Progress unavailable");
    await activity(page, "Activity: 1 operation needs attention").click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();

    // When Retry is used from global feedback
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the server saved the original review's approval
    await expect.poll(() => approvedHunks(biff)).toEqual(["first.ts:1"]);
  });

  test("a hunk approval follows an overlapping file clear without restoring other hunks", async ({
    page,
    biff,
  }) => {
    // Given a file with two changed hunks, at lines 1 and 20
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: {
        "first.ts": {
          before: text(30, { 1: "old", 20: "before" }),
          after: text(30, { 1: "new", 20: "after" }),
        },
      },
    });
    await openReview(page);
    // And both of its hunks are approved
    await page.getByLabel("File reviewed", { exact: true }).click();
    await expect.poll(() => approvedHunks(biff)).toEqual(["first.ts:1", "first.ts:20"]);
    // And a whole-file clear is held
    const held = await holdRequests(page, "review.saveApprovals");
    await page.getByLabel("File reviewed", { exact: true }).click();

    // When just the first hunk is marked reviewed while the clear is pending
    await page.getByRole("main", { name: "Diff reading surface", exact: true }).focus();
    await page.keyboard.press("Space");
    // And the server gets the clear, then the approval, in the order the reader made them. Nothing
    // orders the two saves in the browser, so wait until the approval is held behind the clear.
    await held.waitForHeld(2);
    await held.release();
    await expect(activity(page, "Activity: Saved")).toBeVisible();

    // Then only the first hunk remains approved
    expect(await approvedHunks(biff)).toEqual(["first.ts:1"]);
  });

  test("file navigation shortcuts work while the progress toggle retains focus", async ({
    page,
    biff,
  }) => {
    // Given a working copy that changes two files
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    await openReview(page);
    // And keyboard focus remains on the optimistic progress toggle
    await page.getByLabel("File reviewed", { exact: true }).click();

    // When the reader uses the next-file shortcut (ArrowRight moves forward in jump history instead)
    await page.keyboard.press("l");

    // Then navigation advances without requiring a click on the diff
    await expect(page.getByLabel("Current file")).toHaveAttribute("title", "second.ts");
  });

  test("shifted file completion works from the progress toggle", async ({ page, biff }) => {
    // Given a working copy that changes two files
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    await openReview(page);
    // And an unreviewed file with its progress toggle focused
    await page.getByLabel("File reviewed", { exact: true }).focus();

    // When the reader marks the file and advances with Shift+L
    await page.keyboard.press("Shift+L");

    // Then the next file opens immediately
    await expect(page.getByLabel("Current file")).toHaveAttribute("title", "second.ts");
  });

  test("Space on the progress toggle preserves native button activation", async ({
    page,
    biff,
  }) => {
    // Given a working copy that changes two files
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    await openReview(page);
    // And keyboard focus on the file progress toggle
    await page.getByLabel("File reviewed", { exact: true }).focus();

    // When Space activates the button
    await page.keyboard.press("Space");
    await expect(page.getByLabel("File reviewed", { exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Then hunk completion has not stolen Space and advanced to another file
    await expect(page.getByLabel("Current file")).toHaveAttribute("title", "first.ts");
  });

  test("navigation letters remain text in an editing control", async ({ page, biff }) => {
    // Given a working copy that changes two files
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": oneLineChange(), "second.ts": oneLineChange() },
    });
    await openReview(page);
    // And a text input inside the reading surface, including a shadow boundary
    await page
      .getByRole("main", { name: "Diff reading surface", exact: true })
      .evaluate((surface) => {
        const host = document.createElement("div");
        surface.append(host);
        const input = document.createElement("input");
        input.setAttribute("aria-label", "Shortcut typing fixture");
        host.attachShadow({ mode: "open" }).append(input);
        input.focus();
      });

    // When typing a file-navigation key
    await page.keyboard.press("l");
    await expect(page.getByLabel("Shortcut typing fixture")).toHaveValue("l");

    // Then the viewer has not navigated through the shadow-root input
    await expect(page.getByLabel("Current file")).toHaveAttribute("title", "first.ts");
  });

  test("Shift+Space saves exact matches only within the current file", async ({ page, biff }) => {
    // Given the same edit twice in one file, a trailing-whitespace variant, and the same edit in another file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": repeatedEdits(), "second.ts": oneLineChange() },
    });
    await openReview(page);

    // When approving all matches of the first logical hunk
    await page.keyboard.press("Shift+Space");

    // Then the server saved only the two exact matches in this file
    await expect.poll(() => approvedHunks(biff)).toEqual(["first.ts:2", "first.ts:20"]);
  });

  test("Shift+Space advances past matching hunks while the batch is held", async ({
    page,
    biff,
  }) => {
    // Given the same edit twice in one file, a trailing-whitespace variant, and the same edit in another file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": repeatedEdits(), "second.ts": oneLineChange() },
    });
    // And saves of the first file are held
    const held = await holdRequests(page, "review.saveApprovals", savesFile("first.ts"));
    await openReview(page);

    // When approving matching hunks and then the next distinct edit
    await page.keyboard.press("Shift+Space");
    await expect(
      page.getByRole("progressbar", { name: "Hunk review progress", exact: true }),
    ).toHaveAttribute("aria-valuenow", "2");
    await page.keyboard.press("Space");

    // Then navigation reaches the next file before persistence completes
    await expect(page.getByLabel("Current file")).toHaveAttribute("title", "second.ts");
    await held.waitForHeld(2);
    await held.release();
  });

  test("failed matching approvals can be retried after navigating away", async ({ page, biff }) => {
    // Given the same edit twice in one file, a trailing-whitespace variant, and the same edit in another file
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": repeatedEdits(), "second.ts": oneLineChange() },
    });
    // And saving progress fails
    const failing = await failRequests(page, "review.saveApprovals", "Progress unavailable");
    await openReview(page);
    await page.keyboard.press("Shift+Space");
    await page.keyboard.press("l");
    await activity(page, "Activity: 1 operation needs attention").click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    // And the server recovers
    await failing.stop();

    // When retrying the retained batch
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the server saved both matching approvals
    await expect.poll(() => approvedHunks(biff)).toEqual(["first.ts:2", "first.ts:20"]);
  });
});

/** Open the `fixture` working copy's review, and wait until progress can be saved. */
async function openReview(page: Page): Promise<void> {
  await page.goto("/workspaces/fixture");
  await expect(page.getByLabel("File reviewed", { exact: true })).toBeEnabled();
  await page.locator("[data-biff-focused]").waitFor();
}

/** The approvals the server saved for the `fixture` review, as `path:old line`, such as `first.ts:20`. */
async function approvedHunks(biff: Biff): Promise<string[]> {
  // The page loaded this review already; loading it again finds the same one.
  const review = await biff.api.workingCopies.openDiff.query({ id: "fixture" });
  const approvals = await biff.api.review.approvals.query({
    review: { workingCopy: "fixture", id: review.identity!.id },
  });
  return approvals.map((approval) => `${approval.path}:${approval.oldLine}`).sort();
}

/** Picks saves that change approvals in one file, such as `first.ts`. */
function savesFile(path: string): (input: ProcedureInput<"review.saveApprovals">) => boolean {
  return (input) => input.changes.some((change) => change.identity.path === path);
}

/** A one-line file whose only line changes from `old` to `new`. */
function oneLineChange(): FileChange {
  return { before: "old\n", after: "new\n" };
}

/**
 * Different context and coordinates must not split identical logical edits.
 *
 * Lines 2 and 20 change `old` to `new`, with different context around each. Line 40 changes it to
 * `new ` with a trailing space. Fingerprints ignore indentation but keep trailing whitespace, so
 * line 40 is not a match.
 */
function repeatedEdits(): FileChange {
  return {
    before: text(45, {
      1: "test one",
      2: "old",
      3: "end one",
      19: "test two",
      20: "old",
      21: "end two",
      40: "old",
    }),
    after: text(45, {
      1: "test one",
      2: "new",
      3: "end one",
      19: "test two",
      20: "new",
      21: "end two",
      40: "new ",
    }),
  };
}

/**
 * A file of `length` numbered lines, with some lines replaced.
 *
 * I.e. `text(3, { 2: "old" })` is `"line 1\nold\nline 3\n"`.
 */
function text(length: number, lines: Record<number, string>): string {
  return Array.from({ length }, (_, index) => `${lines[index + 1] ?? `line ${index + 1}`}\n`).join(
    "",
  );
}
