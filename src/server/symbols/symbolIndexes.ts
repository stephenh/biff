import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { FileDiffLoadedFiles } from "@pierre/diffs";
import type { ReviewSymbol, SymbolFile, SymbolIndex } from "../../shared/symbols";
import { forEachLimited, runCommand } from "../daemon/commands";
import { queryReviewByAlias } from "../stores/reviewStore";
import { findOrCreateReview } from "../reviews/reviews";
import type { Storage } from "../database/storage";
import { errorMessage } from "../../shared/errors";
import { querySymbolIndex, upsertSymbolIndex } from "../stores/symbolIndexStore";

export interface SymbolSource {
  alias: string;
  /** An explicit comparison tuple, not a digest or a mutable branch name. */
  revision: string;
  files: SymbolFile[];
  load(file: SymbolFile): Promise<FileDiffLoadedFiles>;
  /**
   * A revision that names one file's old and new text, such as its blob SHAs, or undefined.
   *
   * A push that leaves a file unchanged keeps its revision, so the file's saved index is reused
   * without loading its source. Without one, the file is saved under `revision`.
   */
  fileRevision?(file: SymbolFile): Promise<string | undefined>;
}

interface IndexJob {
  source: SymbolSource;
  result: SymbolIndex;
  pending: boolean;
}
interface OutlineEntry {
  name: string;
  symbolType: string;
  range: { start: { line: number } };
  members?: OutlineEntry[];
}
export const astGrep = fileURLToPath(
  new URL("ast-grep", import.meta.resolve("@ast-grep/cli/package.json")),
);
export const maxSourceBytes = 5_000_000;

/** How many of a job's files load and parse at once. */
const fileLimit = 4;

/**
 * Index review files' symbols in the background, one job at a time and four files at once.
 *
 * Each file pauses after it finishes, and a large PR never starts more than four source
 * requests or parsers at once. Finished file indexes are saved, so they survive restarts; a
 * failed job can retry.
 */
export class SymbolIndexes {
  private jobs = new Map<string, IndexJob>();
  private queue: IndexJob[] = [];
  private work?: Promise<void>;
  private version?: Promise<string>;

  constructor(private storage: Storage) {}

  /**
   * The index for these files as it stands now, starting a job when none exists.
   *
   * It never waits.
   */
  read(source: SymbolSource, retry = false): SymbolIndex {
    const key = JSON.stringify([source.alias, source.revision, source.files]);
    let job = this.jobs.get(key);
    if (!job || (retry && job.result.state === "failed")) {
      job = {
        source,
        result: {
          symbols: [],
          completed: 0,
          total: source.files.length,
          state: "indexing",
          errors: [],
        },
        pending: true,
      };
      this.jobs.set(key, job);
      this.queue.push(job);
      void this.drain();
    }
    return job.result;
  }

  /**
   * Run the queued jobs, in a `Storage` queue so shutdown waits for them before closing SQLite.
   *
   * When it holds more than 16 jobs, it drops the oldest finished ones, never a queued job.
   */
  drain(): Promise<void> {
    if (this.work) return this.work;
    this.work = this.storage
      .serialize("symbol-indexes", async () => {
        // Start nothing, not even the ast-grep version check, until `read` has answered.
        await Bun.sleep(0);
        while (this.queue.length) {
          const job = this.queue.shift()!;
          try {
            await this.index(job);
          } catch (cause) {
            job.result.errors.push(errorMessage(cause));
          }
          job.result.state = job.result.errors.length ? "failed" : "complete";
          job.pending = false;
          for (const [key, entry] of this.jobs) {
            if (this.jobs.size <= 16) break;
            if (!entry.pending) this.jobs.delete(key);
          }
        }
      })
      .finally(() => {
        this.work = undefined;
        if (this.queue.length) void this.drain();
      });
    return this.work;
  }

  /** Index each file of a job, using its saved index when there is one, and save new ones. */
  private async index(job: IndexJob): Promise<void> {
    const source = job.source;
    const version = await (this.version ??= this.executableVersion().catch((error) => {
      this.version = undefined;
      throw error;
    }));
    await findOrCreateReview(this.storage, source.alias);

    // Files finish out of order, but symbols are published in manifest order. `finished[i]` holds
    // file i's symbols until every earlier file is published, and `published` counts the files
    // already published. I.e. when file 1 finishes before file 0, it waits in `finished[1]`
    // until file 0 finishes; then both are published and `published` becomes 2.
    const finished: (ReviewSymbol[] | undefined)[] = [];
    let published = 0;
    await forEachLimited(source.files, fileLimit, async (file, index) => {
      try {
        finished[index] = await this.indexFile(source, file, version);
      } catch (cause) {
        // A failed file publishes no symbols, so it doesn't hold up the files after it.
        finished[index] = [];
        job.result.errors.push(`${file.path}: ${errorMessage(cause)}`);
      }
      while (finished[published]) {
        for (const symbol of finished[published]!) job.result.symbols.push(symbol);
        published++;
      }
      job.result.completed++;
      // Let interactive requests run between cache reads, parsing and writes too.
      await Bun.sleep(10);
    });
  }

  /**
   * One file's symbols, from its saved index when there is one, or else parsed and saved.
   *
   * It looks the review up again after each await, because linking a local review to its PR can
   * merge the review into another one meanwhile.
   */
  private async indexFile(
    source: SymbolSource,
    file: SymbolFile,
    version: string,
  ): Promise<ReviewSymbol[]> {
    const key = {
      revision: (await source.fileRevision?.(file)) ?? source.revision,
      path: file.path,
      oldPath: file.oldPath,
      indexerVersion: version,
    };
    let review = queryReviewByAlias(this.storage.db, source.alias)!;
    const saved = querySymbolIndex(this.storage.db, { ...key, reviewId: review.id });
    if (saved) return saved;
    const contents = await source.load(file);
    const symbols = await outlineSymbols(file, contents);
    review = queryReviewByAlias(this.storage.db, source.alias)!;
    upsertSymbolIndex(this.storage.db, { ...key, reviewId: review.id }, symbols);
    return symbols;
  }

  /** Include both the pinned binary and our mapping rules in cache identity. */
  private async executableVersion(): Promise<string> {
    try {
      const version = await runCommand([astGrep, "--version"]);
      if (!version.startsWith("ast-grep ")) throw new Error("Unexpected ast-grep version output");
      return `biff-symbols-1:${version.trim()}`;
    } catch (cause) {
      throw new Error(
        `Could not start the bundled ast-grep. Run bun install with optional dependencies and its trusted postinstall, then Retry. ${errorMessage(cause)}`,
      );
    }
  }
}

/**
 * Parse both complete source sides in an isolated directory, preserving filename-based language detection.
 *
 * Never point ast-grep at the working copy or load repository configuration.
 * Source limits keep one generated file from dominating speculative CPU and memory.
 */
export async function outlineSymbols(
  file: SymbolFile,
  contents: FileDiffLoadedFiles,
): Promise<ReviewSymbol[]> {
  const sources = [
    {
      side: "LEFT" as const,
      name: file.oldPath,
      contents: contents.oldFile?.contents ?? "",
      folder: "old",
    },
    {
      side: "RIGHT" as const,
      name: file.path,
      contents: contents.newFile?.contents ?? "",
      folder: "new",
    },
  ];
  // Skip oversized files, usually generated code, quietly: the reviewer can't act on an error.
  // The empty result is saved like any other, so this logs once per file and revision.
  if (sources.some((source) => Buffer.byteLength(source.contents) > maxSourceBytes)) {
    console.warn(`Skipping symbols for ${file.path}: it exceeds the 5 MB symbol-indexing limit`);
    return [];
  }
  if (sources.some((source) => source.contents.includes("\0"))) return [];
  const directory = await mkdtemp(join(tmpdir(), "biff-symbols-"));
  try {
    // Explicit configuration prevents discovery of a parent sgconfig.yml or custom native grammars.
    const config = join(directory, "sgconfig.yml");
    await writeFile(config, "ruleDirs: []\n");
    for (const source of sources) {
      await mkdir(join(directory, source.folder));
      await writeFile(join(directory, source.folder, basename(source.name)), source.contents);
    }
    const output = await runCommand(
      [
        astGrep,
        "outline",
        "--config",
        config,
        "--custom-languages",
        "ignore",
        "--threads",
        "1",
        "--items",
        "structure",
        "--view",
        "expanded",
        "--json=compact",
        ...sources.map((source) => join(directory, source.folder, basename(source.name))),
      ],
      { cwd: directory },
    );
    const symbols: ReviewSymbol[] = [];
    const outlines = JSON.parse(output) as { path: string; items: OutlineEntry[] }[];
    if (!Array.isArray(outlines)) throw new Error("Invalid ast-grep outline output");
    for (const outline of outlines) {
      const source = sources.find(
        (entry) => outline.path === join(directory, entry.folder, basename(entry.name)),
      );
      if (!source) throw new Error("ast-grep returned an unexpected source path");
      for (const item of outline.items) appendSymbol(symbols, item, file.path, source.side);
    }
    return symbols;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Flatten the outline while retaining each member's class/module context and one-based source line. */
function appendSymbol(
  symbols: ReviewSymbol[],
  item: OutlineEntry,
  path: string,
  side: ReviewSymbol["side"],
  scope?: string,
): void {
  if (
    typeof item.name !== "string" ||
    !Number.isSafeInteger(item.range?.start?.line) ||
    item.range.start.line < 0
  )
    throw new Error("Invalid ast-grep declaration");
  symbols.push({
    name: item.name,
    kind: item.symbolType,
    path,
    side,
    line: item.range.start.line + 1,
    ...(scope ? { scope } : {}),
  });
  for (const member of item.members ?? [])
    appendSymbol(symbols, member, path, side, scope ? `${scope}.${item.name}` : item.name);
}
