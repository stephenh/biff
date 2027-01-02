import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { FileDiffLoadedFiles, FileDiffMetadata } from "@pierre/diffs";
import { searchLines, type SearchLine } from "./search";
import { ModalHeader } from "../ui/ModalHeader";
import { pickerShortcuts } from "../app/shortcutDefinitions";
import { useActivity } from "../resources/activity";

/** How many matching lines to list for one file, and for the whole review. */
const fileLimit = 200;
const reviewLimit = 500;
/** How long to collect loaded files before listing their matches, in ms. */
const indexInterval = 250;

interface SearchOverlayProps {
  files: FileDiffMetadata[];
  query: string;
  onQueryChange: (query: string) => void;
  selected?: string;
  onSelectedChange: (key: string | undefined) => void;
  loadContents?: (file: FileDiffMetadata) => Promise<FileDiffLoadedFiles>;
  onSelect: (fileIndex: number, line?: SearchLine) => void;
  onAccept: (fileIndex: number, line?: SearchLine) => void;
  onClose: () => void;
}

/**
 * Search across every file of the review in an overlay.
 *
 * The reading pane moves only when a result is chosen.
 */
export function SearchOverlay(props: SearchOverlayProps) {
  // Search the diff's own lines at first, then each file's whole text once its source loads.
  const diffLines = useMemo(
    () => new Map(props.files.map((file) => [file, searchLines(file)])),
    [props.files],
  );
  const [sourceLines, setSourceLines] = useState(new Map<FileDiffMetadata, SearchLine[]>());
  const [loading, setLoading] = useState(Boolean(props.loadContents));
  const [failures, setFailures] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const loadActivityKey = useActivity({
    label: "Load sources for review search",
    loading,
    error: failures
      ? `Full source unavailable for ${failures} files; searching their diff lines.`
      : undefined,
    retry: () => setAttempt((value) => value + 1),
  });
  const input = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLElement>(null);
  const restoreSelection = useRef(props.selected);
  const needle = props.query.trim().toLowerCase();
  const { groups, count } = useMemo(
    () => findMatches(new Map([...diffLines, ...sourceLines]), props.files, needle),
    [diffLines, sourceLines, needle],
  );

  useEffect(() => {
    const previous = document.activeElement;
    input.current?.select();
    /** Repeated find shortcuts select the current query for replacement. */
    function keydown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        input.current?.select();
      }
      if (event.key === "Escape") {
        event.preventDefault();
        props.onClose();
      }
    }
    window.addEventListener("keydown", keydown);
    return () => {
      window.removeEventListener("keydown", keydown);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    if (!restoreSelection.current) return;
    const result = Array.from(
      panel.current?.querySelectorAll<HTMLButtonElement>("[data-search-result]") ?? [],
    ).find((button) => button.dataset.searchResult === restoreSelection.current);
    if (result) {
      restoreSelection.current = undefined;
      result.focus();
      result.scrollIntoView({ block: "nearest" });
    }
  }, [sourceLines]);

  useEffect(() => {
    if (!props.loadContents) return;
    setLoading(true);
    setFailures(0);
    let stopped = false;
    let cursor = 0;
    let arrived: [FileDiffMetadata, SearchLine[]][] = [];
    // List new matches a few times a second. Doing it for every file would redraw the results
    // hundreds of times in a large review, while the reader types.
    const timer = setInterval(listArrived, indexInterval);

    /** Add the newly loaded files to the search. */
    function listArrived() {
      if (!arrived.length) return;
      const batch = arrived;
      arrived = [];
      setSourceLines((current) => new Map([...current, ...batch]));
    }

    /**
     * Load the next file's source until none are left.
     *
     * A few of these run at once, so a large review doesn't flood the server.
     */
    async function worker() {
      while (!stopped && cursor < props.files.length) {
        const file = props.files[cursor++];
        try {
          const contents = await props.loadContents!(file);
          if (!stopped) arrived.push([file, searchLines(file, contents)]);
        } catch {
          if (!stopped) setFailures((count) => count + 1);
        }
      }
    }
    void Promise.all([worker(), worker(), worker()]).then(() => {
      clearInterval(timer);
      if (stopped) return;
      listArrived();
      setLoading(false);
    });
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [props.files, props.loadContents, attempt]);

  /** Focusing a result previews its source location without dismissing search. */
  function preview(fileIndex: number, line?: SearchLine) {
    props.onSelectedChange(resultKey(props.files[fileIndex].name, line));
    props.onSelect(fileIndex, line);
  }

  /** Mouse activation also works when the browser does not focus clicked buttons. */
  function accept(fileIndex: number, line?: SearchLine) {
    props.onSelectedChange(resultKey(props.files[fileIndex].name, line));
    props.onAccept(fileIndex, line);
    props.onClose();
  }

  return (
    <section
      ref={panel}
      className="search-overlay"
      role="dialog"
      aria-label="Find in review"
      onKeyDown={(event) => {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const typing = event.target === input.current;
        const down = event.key === "ArrowDown" || (!typing && event.key === "j");
        const up = event.key === "ArrowUp" || (!typing && event.key === "k");
        if (!down && !up && !(event.key === "Enter" && typing)) return;
        const results = Array.from(
          panel.current?.querySelectorAll<HTMLButtonElement>("[data-search-result]") ?? [],
        ).filter((button) => button.getClientRects().length > 0);
        // File headings remain clickable, but symbol navigation stops only at matching lines.
        const options = results.some((button) => button.classList.contains("search-result"))
          ? results.filter((button) => button.classList.contains("search-result"))
          : results;
        if (!options.length) return;
        event.preventDefault();
        restoreSelection.current = undefined;
        if (event.key === "Enter") {
          (
            options.find((button) => button.dataset.searchResult === props.selected) ?? options[0]
          ).click();
          return;
        }
        const focused = options.indexOf(document.activeElement as HTMLButtonElement);
        const index =
          focused < 0 && !typing
            ? options.findIndex((button) => button.dataset.searchResult === props.selected)
            : focused;
        const next =
          index < 0
            ? down
              ? 0
              : options.length - 1
            : Math.max(0, Math.min(options.length - 1, index + (down ? 1 : -1)));
        options[next].focus();
        options[next].scrollIntoView({ block: "nearest" });
      }}
    >
      <ModalHeader
        title="Find in review"
        closeLabel="Close search"
        activityKeys={[loadActivityKey]}
        onClose={props.onClose}
        shortcuts={[
          ...pickerShortcuts,
          { keys: "j", description: "Next result (outside search field)" },
          { keys: "k", description: "Previous result (outside search field)" },
          { keys: "Mod+f", description: "Select search query" },
        ]}
      />
      <div className="search-input">
        <input
          ref={input}
          aria-label="Search files and symbols"
          placeholder="Search files and symbols…"
          value={props.query}
          onChange={(event) => {
            restoreSelection.current = undefined;
            props.onSelectedChange(undefined);
            props.onQueryChange(event.target.value);
          }}
        />
      </div>
      <p className="search-summary" role="status">
        {needle
          ? `${count} matching lines in ${groups.length} files`
          : `${groups.length} files in this review`}
      </p>
      {!props.loadContents && (
        <p className="search-summary">Searching lines included in this patch.</p>
      )}
      <div className="search-results">
        {!groups.length && <p className="search-summary">No matches found.</p>}
        {groups.map((group) => (
          <details key={group.file.name} open>
            <summary>
              <button
                data-search-result={resultKey(group.file.name)}
                onFocus={() => preview(group.index)}
                onClick={() => accept(group.index)}
              >
                <strong>{highlight(group.file.name.split("/").at(-1)!, needle)}</strong>
                <span className="search-path">
                  {group.file.name.includes("/")
                    ? group.file.name.slice(0, group.file.name.lastIndexOf("/"))
                    : ""}
                </span>
              </button>
              <span className="search-count">{group.count}</span>
            </summary>
            {group.shown.map((line) => (
              <button
                className={`search-result search-result-${line.change}`}
                data-search-result={resultKey(group.file.name, line)}
                aria-current={
                  props.selected === resultKey(group.file.name, line) ? "true" : undefined
                }
                key={`${line.side}:${line.line}`}
                onFocus={() => preview(group.index, line)}
                onClick={() => accept(group.index, line)}
                title={line.text}
              >
                <span className="search-line-number">
                  {line.change === "removed" ? "−" : line.change === "added" ? "+" : ""}
                  {line.line}
                </span>
                <code>{highlight(snippet(line.text, needle), needle)}</code>
                {line.hidden && <span className="search-hidden">hidden</span>}
              </button>
            ))}
            {group.count > group.shown.length && (
              <p className="search-summary">
                {group.shown.length
                  ? `Showing first ${group.shown.length} matching lines. Refine your search to see more.`
                  : "Refine your search to see these matches."}
              </p>
            )}
          </details>
        ))}
      </div>
    </section>
  );
}

interface FileMatches {
  file: FileDiffMetadata;
  /** The file's index in the review. */
  index: number;
  /** How many of the file's lines match. */
  count: number;
  /** The matching lines to list, up to `fileLimit` and the rest of `reviewLimit`. */
  shown: SearchLine[];
}

/** Find the files whose name or lines contain `needle`, and count all of the matching lines. */
function findMatches(
  linesByFile: Map<FileDiffMetadata, SearchLine[]>,
  files: FileDiffMetadata[],
  needle: string,
): { groups: FileMatches[]; count: number } {
  const groups: FileMatches[] = [];
  let count = 0;
  let room = reviewLimit;
  for (const [index, file] of files.entries()) {
    const limit = Math.min(fileLimit, room);
    const shown: SearchLine[] = [];
    let matches = 0;
    for (const line of needle ? linesByFile.get(file)! : []) {
      if (!line.lowerText.includes(needle)) continue;
      matches++;
      if (shown.length < limit) shown.push(line);
    }
    const names = `${file.name} ${file.prevName ?? ""}`.toLowerCase();
    if (!matches && !names.includes(needle)) continue;
    room -= shown.length;
    count += matches;
    groups.push({ file, index, count: matches, shown });
  }
  return { groups, count };
}

/** Source coordinates keep the selection stable as full-source matches arrive. */
function resultKey(path: string, line?: SearchLine): string {
  return JSON.stringify([path, line?.side, line?.line]);
}

/**
 * The line from up to 40 characters before the match, so a match far into a long line still shows.
 */
function snippet(text: string, needle: string): string {
  const start = Math.max(0, text.toLowerCase().indexOf(needle) - 40);
  return `${start ? "…" : ""}${text.slice(start).trimEnd()}`;
}

/** Highlight literal matches without interpreting symbols as regular expressions. */
function highlight(text: string, needle: string): ReactNode {
  if (!needle) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  let index = text.toLowerCase().indexOf(needle);
  while (index >= 0) {
    parts.push(
      text.slice(cursor, index),
      <mark key={index}>{text.slice(index, index + needle.length)}</mark>,
    );
    cursor = index + needle.length;
    index = text.toLowerCase().indexOf(needle, cursor);
  }
  parts.push(text.slice(cursor));
  return parts;
}
