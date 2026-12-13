import { describe, expect, it } from "bun:test";
import { testOutline } from "../../../src/server/symbols/testOutline";

describe("testOutline", () => {
  it("keeps nested suites and parameterized tests in source order", async () => {
    // Given a Playwright suite with a nested suite and a sibling test
    const source = `test.describe("Checkout", () => {
      describe.only('Cards', () => {
        it.skip.each([1, 2])("pays %s", () => {});
      });
      test.todo("cancel");
    });
    test("sign out", () => {});`;
    // When the reviewer lists the tests
    const tests = await testOutline("cart.spec.ts", source);
    // Then each entry spans its full call and names only the suites that enclose it
    expect(tests).toEqual([
      { kind: "suite", name: "Checkout", line: 1, endLine: 6, parents: [] },
      { kind: "suite", name: "Cards", line: 2, endLine: 4, parents: ["Checkout"] },
      { kind: "test", name: "pays %s", line: 3, endLine: 3, parents: ["Checkout", "Cards"] },
      { kind: "test", name: "cancel", line: 5, endLine: 5, parents: ["Checkout"] },
      { kind: "test", name: "sign out", line: 7, endLine: 7, parents: [] },
    ]);
  });

  it("keeps template names without running JavaScript", async () => {
    // Given a multiline call alongside test-like text and a regular expression
    const source = `// it("comment", fn)
      const example = 'test("example", fn)';
      /a/.test("a");
      it(
        \`renders \${value}\`,
        () => render(<Cart />),
      );`;
    // When the reviewer lists the tests
    const tests = await testOutline("cart.test.jsx", source);
    // Then only the actual call appears, with its original template
    expect(tests).toEqual([
      { kind: "test", name: "renders ${value}", line: 4, endLine: 7, parents: [] },
    ]);
  });

  it("groups Python test methods by class", async () => {
    // Given a pytest class with a helper
    const source = `class TestCart:
    def setup_method(self): pass
    async def test_add(self): pass`;
    // When the reviewer lists the tests
    const tests = await testOutline("test_cart.py", source);
    // Then the class and its test are both destinations
    expect(tests).toEqual([
      { kind: "suite", name: "TestCart", line: 1, endLine: 3, pythonIndent: 0, parents: [] },
      {
        kind: "test",
        name: "test_add",
        line: 3,
        endLine: 3,
        pythonIndent: 4,
        parents: ["TestCart"],
      },
    ]);
  });

  it("places Go subtests under their test function", async () => {
    // Given a Go test with a named subtest
    const source = `func TestCart(t *testing.T) {
      t.Run("add", func(t *testing.T) {})
    }
    func TestingHelper() {}`;
    // When the reviewer lists the tests
    const tests = await testOutline("cart_test.go", source);
    // Then the helper is absent and the subtest names its parent
    expect(tests).toEqual([
      { kind: "test", name: "TestCart", line: 1, endLine: 3, parents: [] },
      { kind: "test", name: "add", line: 2, endLine: 2, parents: ["TestCart"] },
    ]);
  });

  it("lists only Rust functions with a test attribute", async () => {
    // Given a Rust module with two test functions and an ordinary helper
    const source = `#[test]
    fn add() {}
    fn helper() {}
    #[tokio::test]
    #[ignore]
    async fn remove() {}`;
    // When the reviewer lists the tests
    const tests = await testOutline("cart.rs", source);
    // Then the function lines are the destinations
    expect(tests).toEqual([
      { kind: "test", name: "add", line: 2, endLine: 2, parents: [] },
      { kind: "test", name: "remove", line: 6, endLine: 6, parents: [] },
    ]);
  });

  it("uses the title after a tagged table in TSX", async () => {
    // Given a test with a table and an interpolated value
    const source = 'test.each`item\\n${cart}`("renders $item", () => render(<Cart />));';
    // When the reviewer lists the tests
    const tests = await testOutline("cart.test.tsx", source);
    // Then the picker shows one title rather than the table
    expect(tests).toEqual([
      { kind: "test", name: "renders $item", line: 1, endLine: 1, parents: [] },
    ]);
  });

  it("groups unittest methods under their TestCase class", async () => {
    // Given a class that does not start with Test
    const source = "class CartTests(unittest.TestCase):\n    def test_add(self): pass";
    // When the reviewer lists the tests
    const tests = await testOutline("cart.py", source);
    // Then the test still names its suite
    expect(tests[1]?.parents).toEqual(["CartTests"]);
  });

  it("recognizes Rust tests when a comment separates the attribute from the function", async () => {
    // Given a comment between the attribute and the function
    const source = `#[cfg(test)]
    mod cases {
      #[test]
      // A regression in checkout
      fn add() {}
    }`;
    // When the reviewer lists the tests
    const tests = await testOutline("cart.rs", source);
    // Then the module and annotated function are both destinations
    expect(tests).toEqual([
      { kind: "suite", name: "cases", line: 2, endLine: 6, parents: [] },
      { kind: "test", name: "add", line: 5, endLine: 5, parents: ["cases"] },
    ]);
  });

  it("recognizes Go subtests by the enclosing test's parameter", async () => {
    // Given two Run calls, only one on a testing.T
    const source = `func TestHelper() { t.Run("task", fn) }
    func TestCart(tt *testing.T) {
      tt.Run("add", fn)
    }`;
    // When the reviewer lists the tests
    const tests = await testOutline("cart_test.go", source);
    // Then the unrelated Run call and its helper are absent
    expect(tests).toEqual([
      { kind: "test", name: "TestCart", line: 2, endLine: 4, parents: [] },
      { kind: "test", name: "add", line: 3, endLine: 3, parents: ["TestCart"] },
    ]);
  });

  it("lists Joist's it.withCtx tests under their enclosing suite", async () => {
    // Given a Joist test that receives a context
    const title =
      "leaves out an RPRO's option when an earlier option conflicts with it, as checkout does";
    const source = `describe("Checkout", () => {
      it.withCtx("${title}", async (ctx) => {});
    });`;
    // When the reviewer lists the tests
    const tests = await testOutline("checkout.test.ts", source);
    // Then the picker points to the it.withCtx call
    expect(tests[1]).toEqual({
      kind: "test",
      name: title,
      line: 2,
      endLine: 2,
      parents: ["Checkout"],
    });
  });
});
