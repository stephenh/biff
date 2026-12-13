import { testLanguage, type TestEntry } from "../../shared/symbols";
import { runCommand } from "../daemon/commands";
import { astGrep, maxSourceBytes } from "./symbolIndexes";

interface TestResult {
  ruleId: TestEntry["kind"];
  message: { text: string };
  locations: {
    physicalLocation: {
      region: {
        byteOffset: number;
        byteLength: number;
        startLine: number;
        startColumn: number;
        endLine: number;
      };
    };
  }[];
}

/**
 * Find suites and tests in one source revision without running the review's code.
 *
 * Unlike declarations, tests can be calls nested arbitrarily deep in callbacks. Scan for
 * each call and use its source range to recover the hierarchy, even on a single line.
 */
export async function testOutline(path: string, source: string): Promise<TestEntry[]> {
  const language = testLanguage(path);
  if (!language || !source || source.includes("\0")) return [];
  if (Buffer.byteLength(source) > maxSourceBytes)
    throw new Error("Test search is limited to 5 MB per file.");

  // Use stdin outside the repository so the review cannot supply a path, rules or parser.
  // SARIF includes the matched snippet but, unlike --json, doesn't repeat the entire
  // source line for each test in a minified file. Nested suites can still repeat bodies.
  const output = await runCommand(
    [
      astGrep,
      "scan",
      "--stdin",
      "--custom-languages",
      "ignore",
      "--inline-rules",
      rules(language),
      "--format",
      "sarif",
    ],
    { cwd: "/", input: source, maxOutputBytes: 32_000_000 },
  );
  const report: { runs: { results: TestResult[] }[] } = JSON.parse(output);
  const matches = report.runs[0].results.map((result) => ({
    kind: result.ruleId,
    name: result.message.text.replace(/^(["'`])([\s\S]*)\1$/, "$2"),
    ...result.locations[0].physicalLocation.region,
  }));

  // ast-grep can group matches by rule. Put a suite before all its children.
  matches.sort((a, b) => a.byteOffset - b.byteOffset);
  const stack: { name: string; end: number }[] = [];
  return matches.map((match) => {
    const { name, kind, startLine, endLine, byteOffset, byteLength } = match;
    // Ranges exclude the end byte. I.e. a call at 80 is outside a suite spanning [10, 80).
    while (stack.length && stack[stack.length - 1].end <= byteOffset) stack.pop();
    const parents = stack.map((entry) => entry.name);
    // Go tests can contain subtests, so any enclosing match can be a parent.
    stack.push({ name, end: byteOffset + byteLength });
    const entry: TestEntry = { name, kind, line: startLine, endLine, parents };
    // SARIF starts columns at 1, so a top-level Python test has zero indentation.
    if (language === "Python") entry.pythonIndent = match.startColumn - 1;
    return entry;
  });
}

/**
 * Each rule captures the title as NAME. The rule ID tells Biff whether the match is a suite or a test.
 *
 * Only Biff's language names and patterns enter these YAML documents.
 */
function rules(language: NonNullable<ReturnType<typeof testLanguage>>): string {
  switch (language) {
    case "Python":
      return `id: suite
language: Python
message: $NAME
rule:
  kind: class_definition
  has: { field: name, pattern: $NAME }
  any:
    - has: { field: name, regex: ^Test }
    - has: { field: superclasses, regex: TestCase }
---
id: test
language: Python
message: $NAME
rule:
  kind: function_definition
  has: { field: name, pattern: $NAME, regex: ^test_ }`;
    case "Go":
      return `id: test
language: Go
message: $NAME
utils:
  go-test:
    pattern: func $FN($T *testing.T) { $$$BODY }
    has: { field: name, regex: '^Test($|[^a-z])' }
rule:
  any:
    - matches: go-test
      has: { field: name, pattern: $NAME }
    - pattern: $T.Run($NAME, $$$ARGS)
      inside: { stopBy: end, matches: go-test }`;
    case "Rust":
      return [
        rustRule("suite", "mod_item", String.raw`cfg\(\s*test\s*\)`),
        rustRule("test", "function_item", String.raw`(\w+::)*test`),
      ].join("\n---\n");
    default:
      return [
        callRule(language, "suite", "([fx]?describe|suite|context|test\\.describe)"),
        callRule(language, "test", "([fx]?it|it\\.withCtx|[fx]?test|specify)"),
      ].join("\n---\n");
  }
}

/** Rust attributes are siblings of the declaration, sometimes with other attributes or comments in between. */
function rustRule(kind: TestEntry["kind"], node: string, attribute: string) {
  return String.raw`id: ${kind}
language: Rust
message: $NAME
rule:
  kind: ${node}
  has: { field: name, pattern: $NAME }
  follows:
    kind: attribute_item
    regex: '^#\[\s*${attribute}\s*[(\]]'
    stopBy:
      not:
        any: [{kind: attribute_item}, {kind: line_comment}, {kind: block_comment}]`;
}

/** Match the outer call in `test.each(rows)("case %s", fn)` before trying the ordinary form. */
function callRule(language: string, kind: TestEntry["kind"], callee: string) {
  return `id: ${kind}
language: ${language}
message: $NAME
rule:
  any:
    - pattern: $FN.each($$$ROWS)($NAME, $$$REST)
    - pattern: $FN.each\`$$$ROWS\`($NAME, $$$REST)
    - pattern: $FN($NAME, $$$REST)
    - pattern: $FN($NAME)
constraints:
  FN:
    regex: '^${callee}(\\.(only|skip|todo|concurrent|sequential|serial|parallel|failing|fixme))*$'
  NAME:
    any: [{ kind: string }, { kind: template_string }]`;
}
