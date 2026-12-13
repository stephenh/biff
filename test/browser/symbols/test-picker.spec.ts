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
});
