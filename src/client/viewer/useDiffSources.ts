import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { FileDiffContentsLoader, FileDiffLoadedFiles, FileDiffMetadata } from "@pierre/diffs";
import { importSourceMayHelp } from "../../shared/diffs/importGroups";
import { recordFileTiming } from "./diffMetrics";
import { canLoadDiffSource, fullSourceDiff } from "./fullSourceDiff";
import { importGroups } from "../folds/importFolds";

/**
 * Load each diff file's full old and new source, once, for syntax highlighting, imports, and context.
 *
 * The open file loads first. Three background workers then warm the other files whose imports the
 * source may classify, in reading order from the open file. Requests are shared, so a file that a
 * worker is loading does not load twice when the reader opens it. A failure is remembered per file
 * until `retry`; a failed background load retries when its file opens.
 *
 * The open file's source can change how Pierre numbers its rows. When it arrives and navigation has
 * not moved on since the request started, `onSourceUpgrade` lets the viewer keep the cursor on the
 * same source line.
 */
export function useDiffSources(options: {
  load?: FileDiffContentsLoader;
  files: FileDiffMetadata[];
  file: FileDiffMetadata;
  index: number;
  /** Bumped by every navigation, so a slow request can tell whether the reader moved since it started. */
  navigationVersion: RefObject<number>;
  onSourceUpgrade(): void;
}) {
  const load = options.load;
  const files = options.files;
  const file = options.file;
  const requests = useRef(new WeakMap<FileDiffMetadata, Promise<FileDiffLoadedFiles>>());
  const contents = useRef(new WeakMap<FileDiffMetadata, FileDiffLoadedFiles>());
  const failures = useRef(new WeakSet<FileDiffMetadata>());
  const [version, setVersion] = useState(0);
  const [loads, setLoads] = useState(0);
  const needsImportSource = useMemo(
    () => Boolean(load) && importSourceMayHelp(file),
    [file, Boolean(load)],
  );

  useEffect(() => {
    if (!load || (!needsImportSource && !canLoadDiffSource(file))) return;
    if (contents.current.has(file)) return;
    let active = true;
    const started = performance.now();
    // Full source also supplies syntax state before hunks that start inside a
    // template literal or comment. Only import classification holds the initial pane.
    void fetchSource(file).then(
      () => {
        if (active) {
          recordFileTiming(file, {
            phase: "full-source notification",
            durationMs: performance.now() - started,
            outcome: "loaded",
          });
        }
      },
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

    /** Share in-flight requests and cache entries with foreground navigation. */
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

  /** Share full-source requests between syntax highlighting, import recognition and context expansion. */
  function fetchSource(diff: FileDiffMetadata): Promise<FileDiffLoadedFiles> {
    const existing = requests.current.get(diff);
    if (existing) return existing;
    const started = performance.now();
    const navigation = options.navigationVersion.current;
    setLoads((count) => count + 1);
    const request = Promise.resolve()
      .then(() => load!(diff))
      .then(
        (loaded) => {
          recordFileTiming(diff, {
            phase: "source fetch",
            durationMs: performance.now() - started,
            outcome: "loaded",
          });
          contents.current.set(diff, loaded);
          failures.current.delete(diff);
          // Prepare classification while this file is still in the background too.
          importGroups(diff, loaded);
          if (
            navigation === options.navigationVersion.current &&
            diff === file &&
            fullSourceDiff(diff, loaded) !== diff
          )
            options.onSourceUpgrade();
          setVersion((version) => version + 1);
          return loaded;
        },
        (error: unknown) => {
          recordFileTiming(diff, {
            phase: "source fetch",
            durationMs: performance.now() - started,
            outcome: "failed",
          });
          requests.current.delete(diff);
          throw error;
        },
      )
      .finally(() => setLoads((count) => count - 1));
    requests.current.set(diff, request);
    return request;
  }

  /** Keep a reconciled file's imports complete even if its browser source request failed. */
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
    /** Changes whenever a source arrives or fails, for memos that read `contents`. */
    version,
    /** The number of requests in flight. */
    loads,
    /** The open file may have imports that only its source can classify. */
    needsImportSource,
    fetchSource,
    retry,
  };
}
