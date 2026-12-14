import type { ReviewLine } from "./discussions/discussion";

export interface ReviewSymbol extends ReviewLine {
  name: string;
  kind: string;
  scope?: string;
}

export interface SymbolIndex {
  symbols: ReviewSymbol[];
  completed: number;
  total: number;
  state: "indexing" | "complete" | "failed";
  errors: string[];
}

export interface SymbolFile {
  path: string;
  oldPath: string;
}

export interface TestEntry {
  kind: "suite" | "test";
  name: string;
  line: number;
  /** Last source line of the test or suite, including its closing line. */
  endLine: number;
  /** Python uses indentation instead of a closing brace to end a test or class. */
  pythonIndent?: number;
  parents: string[];
}

/** Tests can live alongside production code, especially in Rust, so check the language only. */
export function testLanguage(path: string) {
  if (/\.(?:[cm]?js|jsx)$/i.test(path)) return "JavaScript";
  if (/\.[cm]?ts$/i.test(path)) return "TypeScript";
  if (/\.tsx$/i.test(path)) return "Tsx";
  if (/\.py$/i.test(path)) return "Python";
  if (/\.go$/i.test(path)) return "Go";
  if (/\.rs$/i.test(path)) return "Rust";
}

/**
 * Each identifier in `text`, with its range, including in comments and strings.
 *
 * In JavaScript and TypeScript a private name keeps its `#`, so `#foo` and `foo` stay apart.
 */
export function symbolWords(
  text: string,
  path = "",
): { name: string; start: number; end: number }[] {
  // In other languages, # can start a comment rather than belong to the name.
  // Do not alias #foo to foo: they can be different members of the same class.
  const pattern = /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path)
    ? /(?<![#$_\p{ID_Continue}])#?[$_\p{ID_Start}][$_\p{ID_Continue}]*/gu
    : /(?<![$_\p{ID_Continue}])[$_\p{ID_Start}][$_\p{ID_Continue}]*/gu;
  return Array.from(text.matchAll(pattern), (match) => ({
    name: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
}
