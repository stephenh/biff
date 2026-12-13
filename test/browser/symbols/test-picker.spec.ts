import { createTwoFilesPatch } from "diff";
import { expect, test } from "../support/server";

test.describe("Find test", () => {
  test("t lists only the current file's suites and tests in source order", async ({
    page,
    biff,
  }) => {
    // Given two changed test files
    const cart = 'describe("Shop", () => {\n  it("pays", fn);\n  it("cancels", fn);\n});\n';
    const user = 'test("logs in", fn);\n';
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      description: "Shop tests",
      files: {
        "cart.test.ts": { before: "", after: cart },
        "user.test.ts": { before: "", after: user },
      },
      patch:
        createTwoFilesPatch("cart.test.ts", "cart.test.ts", "", cart) +
        createTwoFilesPatch("user.test.ts", "user.test.ts", "", user),
    });
    await page.goto("/workspaces/fixture/f/cart.test.ts");
    await page.locator("[data-biff-focused]").waitFor();
    // When the reader opens the test picker
    await page.keyboard.press("t");
    // Then the list follows the open file, including its suite
    const picker = page.getByRole("dialog", { name: "Find test", exact: true });
    await expect(picker.getByRole("option").locator(".file-picker-name")).toHaveText([
      "Shop",
      "pays",
      "cancels",
    ]);
  });

  test("searching by suite name distinguishes tests with the same name outside the diff", async ({
    page,
    biff,
  }) => {
    // Given two tests with the same name outside the changed hunk
    const body =
      "\n".repeat(40) +
      `describe("Cards", () => {
  it("pays", debit);
});
describe("Cash", () => {
  it("pays", cash);
});\n`;
    const path = "checkout.spec.ts";
    const before = "// old" + body;
    const after = "// new" + body;
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      description: "Checkout tests",
      files: { [path]: { before, after } },
      patch: createTwoFilesPatch(path, path, before, after),
    });
    await page.goto("/workspaces/fixture");
    await page.locator("[data-biff-focused]").waitFor();
    // When the reader accepts a fuzzy match across both names
    await page.keyboard.press("t");
    await page.getByRole("combobox", { name: "Search tests" }).fill("csh pys");
    await page.getByRole("option", { name: /pays/ }).waitFor();
    await page.keyboard.press("Enter");
    // Then navigation expands the unchanged line in the Cash suite
    await expect(page.locator("[data-biff-focused]")).toHaveText('it("pays", cash);');
  });

  test("selecting a suite on the base jumps to its old line", async ({ page, biff }) => {
    // Given a suite removed from a test file
    const path = "cart.spec.ts";
    const before = 'describe("Archived", () => {\n  test("pays", fn);\n});\n';
    const after = 'test("current", fn);\n';
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      description: "Cart tests",
      files: { [path]: { before, after } },
      patch: createTwoFilesPatch(path, path, before, after),
    });
    await page.goto("/workspaces/fixture");
    await page.getByRole("button", { name: "Find test" }).click();
    await page.getByRole("option", { name: /current/ }).waitFor();
    // When the reader selects the suite from the base
    await page.getByLabel("Test revision").selectOption("LEFT");
    await page.getByRole("option", { name: /Archived/ }).click();
    // Then the URL points at the original suite
    await expect(page).toHaveURL("/workspaces/fixture/f/cart.spec.ts#L1");
  });

  test("each suite counts shared hunks once and includes its own setup changes", async ({
    page,
    biff,
  }) => {
    // Given a setup change, two tests changed together, and an unchanged sibling
    const before = `describe("Shop", () => {
  beforeEach(reset);
  describe("Cards", () => {
    it("pays", debit);
    it("refunds", credit);
  });
  it("cancels", cancel);
});\n`;
    const after = before
      .replace("reset", "setup")
      .replace("debit", "pay")
      .replace("credit", "refund");
    await biff.fakes.workingCopies.create.mutate({
      id: "shop",
      files: { "shop.test.ts": { before, after } },
    });
    await page.goto("/workspaces/shop");
    await page.locator("[data-biff-focused]").waitFor();
    // And the reader approves only the setup change
    await page.keyboard.press("Space");
    await page.locator('.hunk-progress[aria-valuetext="1 of 2 hunks reviewed"]').waitFor();
    // When the reader opens the picker
    await page.keyboard.press("t");
    // Then the outer suite is half reviewed and the unchanged test has no ring
    const rows = page.getByRole("listbox", { name: "Tests in this file" }).getByRole("option");
    await expect
      .poll(() =>
        rows.evaluateAll((options) =>
          options.map(
            (option) => option.querySelector(".file-progress")?.getAttribute("aria-label") ?? null,
          ),
        ),
      )
      .toEqual([
        "1 of 2 hunks reviewed",
        "0 of 1 hunk reviewed",
        "0 of 1 hunk reviewed",
        "0 of 1 hunk reviewed",
        null,
      ]);
  });

  test("the footer counts fully reviewed tests in the file even when filtering", async ({
    page,
    biff,
  }) => {
    // Given two changed tests and an unchanged one in the same suite
    const before = `describe("Shop", () => {
  it.withCtx("pays", async (ctx) => {
    await debit(ctx);
  });
  it("cancels", cancel);
  it("refunds", () => {
    credit();
    settle();
    check();
  });
});\n`;
    const after = before
      .replace("debit", "pay")
      .replace("credit", "refund")
      .replace("check", "verify");
    await biff.fakes.workingCopies.create.mutate({
      id: "shop",
      files: { "shop.test.ts": { before, after } },
    });
    await page.goto("/workspaces/shop");
    await page.locator("[data-biff-focused]").waitFor();
    // And the reader approves the payment test and only one of the refund test's two edits
    await page.keyboard.press("Space");
    await page.keyboard.press("Space");
    await page.locator('.hunk-progress[aria-valuetext="2 of 3 hunks reviewed"]').waitFor();
    // When the reader filters to just the remaining test
    await page.keyboard.press("t");
    await page.getByRole("combobox", { name: "Search tests" }).fill("refunds");
    // Then the footer counts only the first test as complete and excludes the unchanged test
    await expect(page.getByText("1/2 tests reviewed", { exact: true })).toBeVisible();
  });

  test("a deletion inside a test counts on Head without marking the next test changed", async ({
    page,
    biff,
  }) => {
    // Given one deletion inside a test and another between tests
    const before = `it("pays", () => {
  check();
  pay();
});
// obsolete
it("refunds", refund);\n`;
    const after = before.replace("  check();\n", "").replace("// obsolete\n", "");
    await biff.fakes.workingCopies.create.mutate({
      id: "shop",
      files: { "shop.test.ts": { before, after } },
    });
    await page.goto("/workspaces/shop");
    await page.locator("[data-biff-focused]").waitFor();
    // When the reader opens the picker on Head
    await page.keyboard.press("t");
    // Then only the first test has a ring
    const rows = page.getByRole("listbox", { name: "Tests in this file" }).getByRole("option");
    await expect(rows.filter({ has: page.getByRole("img") })).toHaveAccessibleName(/pays/);
  });

  test("a removed test on Base shows partial progress across its hunks", async ({ page, biff }) => {
    // Given a removed test with two independently reviewable paragraphs
    const before = `it("checks the total", () => {
  const cart = checkout();

  expect(cart.total).toEqual(10);
});
it("refunds", refund);\n`;
    const after = 'it("refunds", refund);\n';
    await biff.fakes.workingCopies.create.mutate({
      id: "shop",
      files: { "shop.test.ts": { before, after } },
    });
    await page.goto("/workspaces/shop");
    await page.locator("[data-biff-focused]").waitFor();
    // And the reader approves the first paragraph
    await page.keyboard.press("Space");
    await page.locator('.hunk-progress[aria-valuetext="1 of 2 hunks reviewed"]').waitFor();
    // When the reader switches to the original tests
    await page.keyboard.press("t");
    await page.getByLabel("Test revision").selectOption("LEFT");
    // Then the removed test has a half-full ring
    const removed = page.getByRole("option", { name: /checks the total/ });
    await expect(removed.getByRole("img")).toHaveAccessibleName("1 of 2 hunks reviewed");
  });

  test("on Head, Python tests count deleted final statements but exclude top-level changes", async ({
    page,
    biff,
  }) => {
    // Given a deleted assertion inside one test and a deleted comment after the other
    const before = `def test_pay():
    pay()
    assert paid()

def test_refund():
    refund()
# obsolete
`;
    const after = before.replace("    assert paid()\n", "").replace("# obsolete\n", "");
    await biff.fakes.workingCopies.create.mutate({
      id: "shop",
      files: { "test_shop.py": { before, after } },
    });
    await page.goto("/workspaces/shop");
    await page.locator("[data-biff-focused]").waitFor();
    // When the reader opens the picker on Head
    await page.keyboard.press("t");
    // Then only the test that lost its assertion has a ring
    const rows = page.getByRole("listbox", { name: "Tests in this file" }).getByRole("option");
    await expect(rows.filter({ has: page.getByRole("img") })).toHaveAccessibleName(/test_pay/);
  });
});
