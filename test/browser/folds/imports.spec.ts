import type { Page } from "@playwright/test";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { failRequests, holdRequests, recordRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

const stanzaPatch =
  'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1,6 +1,7 @@\n+import { Added } from "added";\n import { Unchanged } from "unchanged";\n-import { Removed } from "removed";\n+import { Replacement } from "replacement";\n import { Last } from "last";\n-import { Before } from "changed";\n+import { After } from "changed";\n \n-const body = 1;\n+const body = 2;\n';

test.describe("Import folding", () => {
  test.use({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });

  test("a mixed import stanza occupies a single summary while business code stays visible", async ({
    page,
    biff,
  }) => {
    // Given several import changes interleaved with unchanged imports
    // When the review opens
    await openImports(page, biff);
    await page.getByRole("button", { name: "5 Import changes", exact: true }).waitFor();
    // Then folded import lines were never emitted as hidden DOM rows
    await expect(
      page.locator("[data-content] > [data-line]").filter({ hasText: /^import / }),
    ).toHaveCount(0);
  });

  test("expanded imports show deleted, added, and unchanged lines at full size", async ({
    page,
    biff,
  }) => {
    // Given a folded import stanza
    await openImports(page, biff);

    // When its summary is expanded
    await page.getByRole("button", { name: "5 Import changes", exact: true }).click();
    await expect(page.locator("[data-content] > [data-host-fold-expanded]")).toHaveCount(7);
    const heights = await page
      .locator("[data-content] > [data-host-fold-expanded]")
      .evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));

    // Then no import line remains hidden by either import or deletion folding
    expect(heights.every((height) => height >= 35)).toBe(true);
  });

  test("imports can be collapsed again without folding the following business hunk", async ({
    page,
    biff,
  }) => {
    // Given an expanded import stanza
    await openImports(page, biff);
    const button = page.getByRole("button", { name: "5 Import changes", exact: true });
    await button.click();

    // When the reader closes the stanza
    await button.click();

    // Then the changed business statement remains readable
    await expect(
      page.locator('[data-line-type="change-addition"]').filter({ hasText: "const body = 2;" }),
    ).toBeVisible();
  });

  test("hunk navigation never moves back into folded imports", async ({ page, biff }) => {
    // Given the initial cursor on the first business hunk
    await openImports(page, biff);
    await page.getByRole("button", { name: "5 Import changes", exact: true }).waitFor();

    // When the preceding hunk is requested
    await page.keyboard.press("p");

    // Then the cursor stays outside the folded import edits
    await expect(page.locator("[data-biff-focused]")).toHaveText("const body = 2;");
  });

  test("line navigation skips folded import rows", async ({ page, biff }) => {
    // Given the cursor below a collapsed import stanza
    await openImports(page, biff);
    await page.getByRole("button", { name: "5 Import changes", exact: true }).waitFor();

    // When upward navigation reaches the separating blank line and skips Imports
    await page.keyboard.press("k");
    await page.keyboard.press("k");
    await page.keyboard.press("j");

    // Then the next selected readable line is the business addition
    await expect(page.locator("[data-biff-focused]")).toHaveText("const body = 2;");
  });

  test("Enter expands a keyboard-focused import summary", async ({ page, biff }) => {
    // Given keyboard focus on the Imports button
    await openImports(page, biff);
    const summary = page.getByRole("button", { name: "5 Import changes", exact: true });
    await summary.focus();

    // When it is expanded with Enter
    await summary.press("Enter");

    // Then its underlying imports are available for normal reading
    await expect(summary).toHaveAttribute("aria-expanded", "true");
  });

  test("full source folds a specifier-only hunk with its native leading context", async ({
    page,
    biff,
  }) => {
    // Given an import whose opening line is outside the patch
    const patch =
      'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -2,2 +2,2 @@\n-  Before,\n+  After,\n } from "module";\n';
    const before = 'import {\n  Before,\n} from "module";\n';
    const after = 'import {\n  After,\n} from "module";\n';

    // When the background source lookup confirms the declaration
    await openImports(page, biff, { patch, before, after });
    await page.getByRole("button", { name: "2 Import changes", exact: true }).waitFor();

    // Then its separate unchanged-context header is folded into Imports too
    await expect(
      page.locator("[data-content] > [data-separator-first] [data-unmodified-lines]"),
    ).not.toBeVisible();
  });

  test("separate hunks join across proven unchanged imports and expand together", async ({
    page,
    biff,
  }) => {
    // Given two import hunks separated by eight unchanged imports
    const patch =
      'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-import A from "a";\n+import A2 from "a";\n@@ -10 +10 @@\n-import B from "b";\n+import B2 from "b";\n';
    const middle = Array.from(
      { length: 8 },
      (_, index) => `import I${index} from "i${index}";`,
    ).join("\n");
    const before = `import A from "a";\n${middle}\nimport B from "b";`;
    const after = `import A2 from "a";\n${middle}\nimport B2 from "b";`;

    // When the shared summary is expanded
    await openImports(page, biff, { patch, before, after });
    await page.getByRole("button", { name: "4 Import changes", exact: true }).click();

    // Then both imported additions become readable in the same expanded stanza
    await expect(page.locator('[data-content] > [data-line-type="change-addition"]')).toHaveText([
      'import A2 from "a";',
      'import B2 from "b";',
    ]);
  });

  test("reload holds the code pane until import classification has finished", async ({
    page,
    biff,
  }) => {
    // Given the review has loaded once
    await openImports(page, biff);
    await page.getByRole("button", { name: "5 Import changes", exact: true }).waitFor();
    // And full-source lookup is delayed on reload
    const held = await holdRequests(page, "workingCopies.contents");

    // When source classification is still pending
    const requested = page.waitForRequest((request) => isContents(request.url()));
    await page.reload();
    await requested;
    // Then the renderer has not been mounted with unclassified content
    await expect(page.locator("diffs-container")).toHaveCount(0);
    await held.release();
    await page.getByRole("button", { name: "5 Import changes", exact: true }).waitFor();
  });

  test("the import summary matches the native Unmodified bar width", async ({ page, biff }) => {
    // Given an import edit after enough unchanged code to retain a native collapsed-context bar
    const patch =
      'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -4,2 +4,2 @@\n-import A from "a";\n+import B from "b";\n const body = 1;\n';
    const before =
      'const header = 1;\nconst middle = 2;\nconst last = 3;\nimport A from "a";\nconst body = 1;\n';
    const after =
      'const header = 1;\nconst middle = 2;\nconst last = 3;\nimport B from "b";\nconst body = 1;\n';

    // When both the native Unmodified bar and import summary are rendered
    await openImports(page, biff, { patch, before, after });
    await page.getByRole("button", { name: "2 Import changes", exact: true }).waitFor();
    const widthDifference = await page.locator("diffs-container").evaluate((container) => {
      const root = container.shadowRoot!;
      const native = root.querySelector<HTMLElement>(
        "[data-gutter] > [data-separator-first] [data-separator-wrapper]",
      )!;
      const style = getComputedStyle(native);
      const nativeWidth =
        native.getBoundingClientRect().width -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight);
      const fold = root.querySelector<HTMLElement>(
        "[data-gutter] > [data-host-fold] [data-separator-wrapper]",
      )!;
      const foldStyle = getComputedStyle(fold);
      const foldWidth =
        fold.getBoundingClientRect().width -
        parseFloat(foldStyle.paddingLeft) -
        parseFloat(foldStyle.paddingRight);
      return Math.abs(foldWidth - nativeWidth);
    });

    // Then the summary fills the same bar width, including its gutter area
    expect(widthDifference).toBeLessThan(1);
  });

  test("deletions following folded imports retain their own reveal control", async ({
    page,
    biff,
  }) => {
    // Given imports and business code deleted in one continuous block
    const patch =
      'diff --git a/file.ts b/file.ts\ndeleted file mode 100644\n--- a/file.ts\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-import Old from "old";\n-\n-const body = true;\n';
    const before = 'import Old from "old";\n\nconst body = true;\n';
    const after = "";

    // When nearby deleted lines are revealed while Imports stays folded
    await openImports(page, biff, { patch, before, after });
    await page.getByRole("button", { name: "1 Import change", exact: true }).waitFor();
    await page.keyboard.press("d");

    // Then the unrelated deleted statement is still accessible independently
    await expect(
      page.locator("[data-content] > [data-line]").filter({ hasText: "const body = true;" }),
    ).toBeVisible();
  });

  test("the initial selection starts at the first non-import hunk", async ({ page, biff }) => {
    // Given a file with several import hunks before a business hunk
    // When the review first loads
    await openImports(page, biff);

    // Then initial automatic selection skips all folded imports
    await expect(page.locator("[data-biff-focused]")).toHaveText("const body = 2;");
  });

  test("initial selection finds business code inside an edit that also changes imports", async ({
    page,
    biff,
  }) => {
    // Given imports and business code replaced in the same hunk
    const patch =
      'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1,2 +1,2 @@\n-import Old from "old";\n-const body = 1;\n+import New from "new";\n+const body = 2;\n';
    const before = 'import Old from "old";\nconst body = 1;\n';
    const after = 'import New from "new";\nconst body = 2;\n';

    // When the review opens
    await openImports(page, biff, { patch, before, after });

    // Then the initial cursor still selects the actual business addition
    await expect(page.locator("[data-biff-focused]")).toHaveText("const body = 2;");
  });

  test("hunk navigation retains business edits inside partially folded hunks", async ({
    page,
    biff,
  }) => {
    // Given a later hunk contains both imports and business code
    const patch =
      'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1,4 +1,4 @@\n-const first = 1;\n+const first = 2;\n \n-import Old from "old";\n-const second = 1;\n+import New from "new";\n+const second = 2;\n';
    const before = 'const first = 1;\n\nimport Old from "old";\nconst second = 1;\n';
    const after = 'const first = 2;\n\nimport New from "new";\nconst second = 2;\n';
    await openImports(page, biff, { patch, before, after });
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader advances to that hunk
    await page.keyboard.press("n");

    // Then its business code is selected rather than skipping the entire hunk
    await expect(page.locator("[data-biff-focused]")).toHaveText("const second = 2;");
  });

  test("native context hydration preserves import folding and later expansion", async ({
    page,
    biff,
  }) => {
    // Given a partial multiline import with its opening outside the patch
    const patch =
      'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -2,2 +2,2 @@\n-  Before,\n+  After,\n } from "module";\n';
    const before = 'import {\n  Before,\n} from "module";\nconst body = true;\n';
    const after = 'import {\n  After,\n} from "module";\nconst body = true;\n';
    await openImports(page, biff, { patch, before, after });
    await page.getByRole("button", { name: "2 Import changes", exact: true }).waitFor();

    // When native context loading replaces the metadata and the fold is then expanded
    await page.keyboard.press("u");
    await page
      .locator("[data-content] > [data-line]")
      .filter({ hasText: "const body = true;" })
      .waitFor();
    const summary = page.getByRole("button", { name: "2 Import changes", exact: true });
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    await summary.click();

    // Then the complete declaration is rendered with its original syntax
    await expect(page.locator("[data-content] > [data-host-fold-expanded]")).toHaveText([
      "import {",
      "  Before,",
      "  After,",
      '} from "module";',
    ]);
  });

  test("other files are prefetched and navigation reuses their source", async ({ page, biff }) => {
    // Given a review with import changes in two files
    const patch = stanzaPatch + stanzaPatch.replaceAll("file.ts", "next.ts");
    const requests = recordRequests(page, "workingCopies.contents");
    const prefetched = page.waitForResponse(
      (response) =>
        isContents(response.url()) && response.request().postDataJSON().path === "next.ts",
    );

    // When the review opens, the next file finishes loading before it is selected
    await openImports(page, biff, { patch });
    await (await prefetched).finished();
    await page.getByRole("button", { name: "5 Import changes", exact: true }).waitFor();
    await page.keyboard.press("l");
    await expect(page.getByLabel("Current file")).toHaveText("next.ts");
    await page.getByRole("button", { name: "5 Import changes", exact: true }).waitFor();

    // Then each file's full source was fetched only once
    expect(requests).toHaveLength(2);
  });

  test("source prefetch limits background concurrency", async ({ page, biff }) => {
    // Given many files and source responses held in flight
    const patch = Array.from({ length: 8 }, (_, index) =>
      stanzaPatch.replaceAll("file.ts", `file${index}.ts`),
    ).join("");
    const requests = recordRequests(page, "workingCopies.contents");
    await holdRequests(page, "workingCopies.contents");

    // When the review starts fetching source
    await openImports(page, biff, { patch });

    // Then one foreground request and three background requests start, not all eight
    await expect.poll(() => requests.length).toBe(4);
  });

  test("failed speculative source loading is retried when the file is selected", async ({
    page,
    biff,
  }) => {
    // Given the next file's first background fetch fails
    const patch = stanzaPatch + stanzaPatch.replaceAll("file.ts", "next.ts");
    // The filter runs once per request, so it counts next.ts's attempts and fails the first.
    let attempts = 0;
    await failRequests(
      page,
      "workingCopies.contents",
      "Temporary failure",
      (input) => input.path === "next.ts" && ++attempts === 1,
    );
    const failed = page.waitForResponse((response) => isContents(response.url()) && !response.ok());
    await openImports(page, biff, { patch });
    await failed;
    await page.getByRole("button", { name: "5 Import changes", exact: true }).waitFor();

    // When the reader selects that file
    await page.keyboard.press("l");
    await expect(page.getByLabel("Current file")).toHaveText("next.ts");
    await page.getByRole("button", { name: "5 Import changes", exact: true }).waitFor();

    // Then the failed speculative request did not poison the source cache
    expect(attempts).toBe(2);
  });
  test("expanding folded imports reveals their commented stanza", async ({ page, biff }) => {
    // Given a PR that replaces an import
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      title: "Replace an import",
      files: {
        "file.ts": {
          before: 'import Old from "old";\n\nconst body = true;\n',
          after: 'import New from "new";\n\nconst body = true;\n',
        },
      },
    });
    // And a published thread on the replacement
    await biff.fakes.comments.create.mutate({
      alias: "example/repo/1",
      body: "Please check this import.",
      path: "file.ts",
      line: 1,
    });
    await page.goto("/pr/example/repo/1");
    await page.getByRole("button", { name: "2 Import changes · 1 thread", exact: true }).waitFor();

    // When the reader expands the import group containing the thread
    await page.getByRole("button", { name: "2 Import changes · 1 thread", exact: true }).click();

    // Then the import stanza is expanded so its exact comment location is readable
    await expect(
      page.getByRole("button", { name: "2 Import changes · 1 thread", exact: true }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  test("a file whose only edit is an import opens without a selected line", async ({
    page,
    biff,
  }) => {
    // Given a file whose only change replaces one import
    // When the review opens
    await openImportOnlyFile(page, biff);
    // Then no line is selected, because the file's only hunk is folded
    await expect(page.locator("[data-biff-focused]")).toHaveCount(0);
  });

  test("j from a file whose only edit is an import selects the line after the fold", async ({
    page,
    biff,
  }) => {
    // Given a file whose only change replaces one import
    await openImportOnlyFile(page, biff);
    // When the reader moves down a line
    await page.keyboard.press("j");
    // Then the first readable line after the folded import is selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("const body = 1;");
  });
});

/** Open the `fixture` working copy, whose one file changes only its import, and wait for the fold. */
async function openImportOnlyFile(page: Page, biff: Biff): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    files: {
      "file.ts": {
        before: 'import { A } from "a";\nconst body = 1;\n',
        after: 'import { B } from "b";\nconst body = 1;\n',
      },
    },
  });
  await page.goto("/workspaces/fixture");
  await page.getByRole("button", { name: "2 Import changes", exact: true }).waitFor();
  await page.locator('.file-stage[aria-busy="false"]').waitFor();
}

/** A test's diff and the file text behind it; each part left out uses the import stanza. */
interface ImportsFixture {
  patch?: string;
  before?: string;
  after?: string;
}

/**
 * Open the `fixture` working copy, whose change is `patch`.
 *
 * Every file the diff names has the same `before` and `after` text, so each file's import
 * classification reads the same source.
 */
async function openImports(page: Page, biff: Biff, fixture: ImportsFixture = {}): Promise<void> {
  const patch = fixture.patch ?? stanzaPatch;
  const change: FileChange = {
    before:
      fixture.before ??
      'import { Unchanged } from "unchanged";\nimport { Removed } from "removed";\nimport { Last } from "last";\nimport { Before } from "changed";\n\nconst body = 1;\n',
    after:
      fixture.after ??
      'import { Added } from "added";\nimport { Unchanged } from "unchanged";\nimport { Replacement } from "replacement";\nimport { Last } from "last";\nimport { After } from "changed";\n\nconst body = 2;\n',
  };
  const paths = [...patch.matchAll(/^diff --git a\/\S+ b\/(\S+)$/gm)].map((match) => match[1]!);
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Imports fixture",
    files: Object.fromEntries(paths.map((path) => [path, change])),
    patch,
  });
  await page.goto("/workspaces/fixture");
}

/** Whether a URL requests file contents. The viewer loads them to classify imports. */
function isContents(url: string): boolean {
  return /\/api\/trpc\/(?:pr|workingCopies)\.contents(?:\?|$)/.test(url);
}
