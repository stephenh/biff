import { useEffect, useMemo, useRef, useState } from "react";
import type { FileDiffContentsLoader, FileDiffLoadedFiles, FileDiffMetadata } from "@pierre/diffs";
import { importSourceMayHelp, type ImportClassifiedFile } from "../../shared/diffs/importGroups";
import { canLoadDiffSource } from "./fullSourceDiff";
import { importGroups } from "../folds/importFolds";

/**
 * Load each diff file's full old and new source, once, for syntax highlighting, imports, and context.
 *
 * A PR's saved diff already has its import lines. So its files load only when the reader expands
 * unchanged lines, searches, edits, or rephrases a comment that continues outside the hunk. Until
 * then, a hunk that starts inside a multiline comment or template can have the wrong syntax colors.
 *
 * For other diffs, the open file loads first. Three background workers then load the other files
 * with imports that only the source can classify, in reading order from the open file. Requests are
 * shared, so a file that a worker is loading does not load twice when the reader opens it. A failure
 * is remembered per file until `retry`; a failed background load retries when its file opens.
 */
export function useDiffSources(options: {
  load?: FileDiffContentsLoader;
  files: ImportClassifiedFile[];
  file: ImportClassifiedFile;
  index: number;
}) {
  const load = options.load;
  const files = options.files;
  const file = options.file;
  const requests = useRef(new WeakMap<FileDiffMetadata, Promise<FileDiffLoadedFiles>>());
  const contents = useRef(new WeakMap<FileDiffMetadata, FileDiffLoadedFiles>());
  const failures = useRef(new WeakSet<FileDiffMetadata>());
  const openFile = useRef(file);
  openFile.current = file;
  const [version, setVersion] = useState(0);
  const [loads, setLoads] = useState(0);
  const needsImportSource = useMemo(
    () => Boolean(load) && importSourceMayHelp(file),
    [file, Boolean(load)],
  );

  useEffect(() => {
    if (!load || file.importLines || (!needsImportSource && !canLoadDiffSource(file))) return;
    if (contents.current.has(file)) return;
    let active = true;
    // Full source also supplies syntax state before hunks that start inside a
    // template literal or comment. Only import classification holds the initial pane.
    void fetchSource(file).then(
      () => {},
      () => {
        if (active) {
          failures.current.add(file);
          setVersion((version) => version + 1);
        }
      },
    );
    return () => {
      active = false;
    };
  }, [file, needsImportSource, Boolean(load)]);

  useEffect(() => {
    if (!load) return;
    let stopped = false;
    // The visible file already has a foreground request. Warm the remaining
    // candidates in reading order without flooding gh with one request per file.
    const candidates = [...files.slice(options.index + 1), ...files.slice(0, options.index)].filter(
      importSourceMayHelp,
    );
    let cursor = 0;

    /**
     * Load the next candidate's source until none are left.
     *
     * Opening a file reuses a load already started.
     */
    async function prefetch() {
      while (!stopped && cursor < candidates.length) {
        const candidate = candidates[cursor++];
        try {
          await fetchSource(candidate);
        } catch {
          /* A speculative failure stays retryable when the file is opened. */
        }
      }
    }

    for (let worker = 0; worker < 3; worker++) void prefetch();
    return () => {
      stopped = true;
    };
  }, [files, Boolean(load)]);

  /**
   * Load a file's full source once.
   *
   * Syntax highlighting, import folds and context expansion share the request.
   */
  function fetchSource(diff: ImportClassifiedFile): Promise<FileDiffLoadedFiles> {
    const existing = requests.current.get(diff);
    if (existing) return existing;
    const counted = changesView(diff);
    if (counted) setLoads((count) => count + 1);
    const request = Promise.resolve()
      .then(() => load!(diff))
      .then(
        (loaded) => {
          contents.current.set(diff, loaded);
          failures.current.delete(diff);
          // Prepare classification while this file is still in the background too.
          importGroups(diff, loaded);
          if (changesView(diff)) setVersion((version) => version + 1);
          return loaded;
        },
        (error: unknown) => {
          requests.current.delete(diff);
          throw error;
        },
      )
      .finally(() => {
        if (counted) setLoads((count) => count - 1);
      });
    requests.current.set(diff, request);
    return request;
  }

  /**
   * Whether the viewer must render again when this file's source loads.
   *
   * In a saved PR diff, only the open file's source changes what the reader sees. The search overlay
   * loads every file of that diff, and rendering the viewer for each one would make typing lag. In other
   * diffs, any file's source can show that its changes are imports, which changes the file list.
   */
  function changesView(diff: ImportClassifiedFile): boolean {
    return !diff.importLines || diff === openFile.current;
  }

  /** Load the open file's full source again after it failed; the reader's Retry calls this. */
  async function retry() {
    failures.current.delete(file);
    setVersion((version) => version + 1);
    try {
      await fetchSource(file);
    } catch {
      failures.current.add(file);
      setVersion((version) => version + 1);
    }
  }

  /** The loaded source of a file, if it has arrived. */
  function contentsOf(diff: FileDiffMetadata): FileDiffLoadedFiles | undefined {
    return contents.current.get(diff);
  }

  /** Whether the last source request for a file failed. */
  function failed(diff: FileDiffMetadata): boolean {
    return failures.current.has(diff);
  }

  return {
    contentsOf,
    failed,
    /**
     * Changes when a source that affects the view arrives or fails, for memos that read `contents`; see
     * `changesView`.
     */
    version,
    /** The number of requests in flight for sources that affect the view; see `changesView`. */
    loads,
    /** The open file may have imports that only its source can classify. */
    needsImportSource,
    fetchSource,
    retry,
  };
}
