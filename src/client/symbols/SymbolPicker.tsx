import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReviewSymbol, SymbolIndex, TestEntry } from "../../shared/symbols";
import { ModalHeader } from "../ui/ModalHeader";
import { pickerShortcuts } from "../app/shortcutDefinitions";

/**
 * A picker of declarations, for symbol search and for choosing among several with the same name.
 *
 * Progressive results retain the selected declaration, and only accepting a result
 * moves the review. Cap mounted options rather than rendering an entire large index.
 */
export function SymbolPicker(props: {
  index: SymbolIndex;
  candidates?: ReviewSymbol[];
  /** The symbol index's Activity key, so its failure shows in this dialog's header. */
  activityKey: string;
  onSelect(symbol: ReviewSymbol): void;
  onClose(): void;
}) {
  const [side, setSide] = useState<ReviewSymbol["side"]>("RIGHT");
  const symbols = useMemo(
    () => props.candidates ?? props.index.symbols.filter((symbol) => symbol.side === side),
    [props.index.symbols, props.candidates, side],
  );
  const title = props.candidates
    ? `Go to ${props.candidates[0]?.name ?? "definition"}`
    : "Find symbol";
  const indexing = props.index.state === "indexing";
  const failed = props.index.state === "failed";
  return (
    <OutlinePicker
      title={title}
      kind="symbol"
      activityKey={props.activityKey}
      items={symbols}
      find={findSymbols}
      side={side}
      onSideChange={props.candidates ? undefined : setSide}
      empty={
        indexing
          ? "Indexing declarations…"
          : failed
            ? "Symbol index incomplete. Open Activity to retry."
            : "No matching declarations in this review."
      }
      status={
        indexing
          ? `Indexing · ${props.index.completed}/${props.index.total} files`
          : failed
            ? "Index incomplete"
            : undefined
      }
      onSelect={props.onSelect}
      onClose={props.onClose}
    />
  );
}

/**
 * Share focus, keyboard navigation and revision selection between the two outlines.
 *
 * Only the review-wide index needs a display limit. Keep every test in a file reachable
 * with the arrow keys, even when the file has more than 200 tests.
 */
export function OutlinePicker<T extends ReviewSymbol | TestEntry>(props: {
  title: string;
  kind: "test" | "symbol";
  activityKey: string;
  items: T[];
  find(items: T[], query: string): T[];
  side: ReviewSymbol["side"];
  onSideChange?(side: ReviewSymbol["side"]): void;
  empty: string;
  status?: string;
  onSelect(item: T): void;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const matches = useMemo(() => props.find(props.items, query), [props.find, props.items, query]);
  const tests = props.kind === "test";
  const shown = tests ? matches : matches.slice(0, 200);
  const active = Math.max(
    0,
    shown.findIndex((item, index) => symbolKey(item, index) === selected),
  );
  const noun = tests ? "result" : "declaration";

  useEffect(() => {
    const element = dialog.current!;
    const previous = document.activeElement;
    element.showModal();
    input.current?.focus();
    return () => {
      element.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  useEffect(() => {
    dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, query, props.side]);

  /** Move the reader only when they accept a result. */
  function accept(symbol: T) {
    props.onSelect(symbol);
    props.onClose();
  }

  return (
    <dialog
      ref={dialog}
      className="file-picker symbol-picker"
      aria-label={props.title}
      onCancel={(event) => {
        event.preventDefault();
        props.onClose();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        )
          props.onClose();
      }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey) return;
        if (!tests && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "o") {
          event.preventDefault();
          input.current?.select();
          return;
        }
        if (event.ctrlKey || event.metaKey || event.target instanceof HTMLSelectElement) return;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const next = active + (event.key === "ArrowDown" ? 1 : -1);
          if (shown[next]) setSelected(symbolKey(shown[next], next));
        } else if (event.key === "Enter" && event.target === input.current && shown[active]) {
          event.preventDefault();
          accept(shown[active]);
        }
      }}
    >
      <ModalHeader
        title={props.title}
        closeLabel={`Close ${props.kind} picker`}
        activityKeys={[props.activityKey]}
        onClose={props.onClose}
        shortcuts={
          tests
            ? pickerShortcuts
            : [...pickerShortcuts, { keys: "Mod+o", description: "Select symbol query" }]
        }
      />
      <div className="file-picker-input">
        <input
          ref={input}
          role="combobox"
          aria-label={`Search ${props.kind}s`}
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={`${id}-results`}
          aria-activedescendant={shown.length ? `${id}-${active}` : undefined}
          placeholder={
            tests ? "Search tests and suites in this file…" : "Search declarations in this review…"
          }
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelected("");
          }}
        />
        {props.onSideChange && (
          <select
            aria-label={tests ? "Test revision" : "Symbol revision"}
            value={props.side}
            onChange={(event) => {
              props.onSideChange?.(event.target.value as ReviewSymbol["side"]);
              setSelected("");
            }}
          >
            <option value="RIGHT">Head</option>
            <option value="LEFT">Base</option>
          </select>
        )}
      </div>
      <div
        className="file-picker-results"
        id={`${id}-results`}
        role="listbox"
        aria-label={tests ? "Tests in this file" : "Symbols in this review"}
      >
        {shown.map((symbol, index) => (
          <button
            key={symbolKey(symbol, index)}
            id={`${id}-${index}`}
            role="option"
            aria-selected={index === active}
            tabIndex={-1}
            onClick={() => accept(symbol)}
          >
            {"parents" in symbol ? (
              <TestRow entry={symbol} searching={Boolean(query.trim())} />
            ) : (
              <>
                <span className="file-picker-name">
                  <code>{symbol.name}</code>
                  <span className="file-picker-path">
                    {symbol.scope ? `${symbol.scope} · ` : ""}
                    {symbol.path}:{symbol.line}
                  </span>
                </span>
                <span className="symbol-kind">{symbol.kind}</span>
              </>
            )}
          </button>
        ))}
      </div>
      {!shown.length && <p className="file-picker-empty">{props.empty}</p>}
      <div className="file-picker-footer">
        <span role="status">
          {props.status ?? `${matches.length} ${noun}${matches.length === 1 ? "" : "s"}`}
          {matches.length > shown.length ? " · showing first 200; refine your search" : ""}
        </span>
      </div>
    </dialog>
  );
}

/** Show the full suite path when filtering has separated a test from its parent. */
function TestRow(props: { entry: TestEntry; searching: boolean }) {
  const { entry, searching } = props;
  const depth = searching ? 0 : Math.min(entry.parents.length, 6);
  return (
    <>
      <span className="file-picker-name test-name" style={{ paddingInlineStart: `${depth}em` }}>
        {entry.kind === "suite" ? <strong>{entry.name}</strong> : entry.name}
        {searching && entry.parents.length > 0 && (
          <span className="file-picker-path">{entry.parents.join(" › ")}</span>
        )}
      </span>
      <span className="symbol-kind">
        {entry.kind} · {entry.line}
      </span>
    </>
  );
}

/** Fuzzy-match names, with exact and prefix matches ahead of looser subsequences. */
export function findSymbols(symbols: ReviewSymbol[], query: string): ReviewSymbol[] {
  const needle = query.trim().toLowerCase();
  return symbols
    .map((symbol) => ({ symbol, score: matchScore(symbol.name.toLowerCase(), needle) }))
    .filter((entry) => entry.score >= 0)
    .sort(
      (a, b) =>
        a.score - b.score ||
        a.symbol.name.localeCompare(b.symbol.name) ||
        a.symbol.path.localeCompare(b.symbol.path) ||
        a.symbol.line - b.symbol.line,
    )
    .map((entry) => entry.symbol);
}

/**
 * Use the result index for tests and a stable key for declarations.
 *
 * Tests arrive together and may have identical names on the same line. A declaration can
 * move down the list as newly indexed files add results above it.
 */
function symbolKey(symbol: ReviewSymbol | TestEntry, index: number): string {
  if ("parents" in symbol) return String(index);
  return JSON.stringify([
    symbol.path,
    symbol.side,
    symbol.line,
    symbol.name,
    symbol.kind,
    symbol.scope,
  ]);
}

/**
 * Rank contiguous matches first without allocating a regular expression per declaration.
 *
 * Lower is better, and -1 means no match. The bands are:
 * - 0: an exact match, or an empty needle, which ties everything.
 * - 1 + position: the needle appears whole; a prefix scores 1.
 * - 100 + end: the needle's characters appear in order with gaps. `end` is just
 *   past the last matched character, so a tighter match scores lower.
 * The 100 keeps whole matches ahead for names under 99 characters.
 * I.e. for needle "load": "load" is 0, "loadfile" is 1, "reload" is 3,
 * "listofaddresses" is 100 + 8 = 108 (its "d" is at 7), and "lookupdata" is -1
 * because no "d" follows its first "a".
 */
export function matchScore(name: string, needle: string): number {
  if (!needle || name === needle) return 0;
  const contiguous = name.indexOf(needle);
  if (contiguous >= 0) return 1 + contiguous;
  // Match each needle character after the previous match.
  let cursor = 0;
  for (const character of needle) {
    const next = name.indexOf(character, cursor);
    if (next < 0) return -1;
    cursor = next + 1;
  }
  return 100 + cursor;
}
