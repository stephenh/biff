import { structuredPatch } from "diff";
import type {
  SnapshotContents,
  WorkingCopyProvider,
} from "../../src/server/workingCopies/workingCopyProvider";
import type {
  LocalSnapshot,
  Revision,
  WorkingCopy,
} from "../../src/shared/workingCopies/workingCopies";

/** One file's text before and after the change; a missing side means the file was added or deleted. */
export interface FileChange {
  before?: string;
  after?: string;
}

/** A working copy as the fake holds it: one bookmark with a commit above its base, and maybe a parent. */
export interface FakeWorkingCopy {
  workingCopy: WorkingCopy;
  bookmark: string;
  /** The base bookmark's name, such as `main`, which the review's toolbar shows. */
  baseLabel: string;
  base: Revision;
  selected: Revision;
  /** Each changed file by path, in the order the patch lists them. */
  files: Record<string, FileChange>;
  /**
   * The files in each amended commit, keyed by its old commit ID. A reader can still have that
   * commit's diff open.
   */
  amended: Record<string, Record<string, FileChange>>;
  /** The diff from `base` to `selected`, derived from `files` unless a test wrote its own. */
  patch: string;
  /** The commit below `selected`, with its own change. A review names it `@-`. */
  parent?: { revision: Revision; files: Record<string, FileChange>; patch: string };
}

/** `FakeWorkingCopyProvider.save`'s options: the files, and any field a test cares about. */
export interface FakeWorkingCopyOptions {
  id: string;
  files: Record<string, FileChange>;
  name?: string;
  bookmark?: string;
  baseLabel?: string;
  description?: string;
  /** A hand-written patch, for shapes `files` can't express, such as a rename. */
  patch?: string;
  /** A commit below the change. `files` is what its own change edits, and `@-` reviews it. */
  parent?: { files: Record<string, FileChange>; description?: string };
}

/**
 * Working copies as a stateful fake, in place of jj and Git, for browser tests.
 *
 * Each working copy has one bookmark whose single commit changes `files`. Reviews and file
 * contents answer from that state, so the server loads, records and serves them as it would from
 * a real repository. Real jj and Git stay covered by `test/e2e` and the working-copy unit tests.
 */
export class FakeWorkingCopyProvider implements WorkingCopyProvider {
  readonly workingCopies = new Map<string, FakeWorkingCopy>();
  /** Holds and failures on reading one file's contents, from `hold` and `fail`. */
  private faults = new Set<{ path: string; before(): Promise<void> }>();

  /** Make reads of `path`'s contents wait until `release` runs, as a slow disk or jj would. */
  hold(path: string): { release(): void } {
    const released = Promise.withResolvers<void>();
    const fault = { path, before: () => released.promise };
    this.faults.add(fault);
    return {
      release: () => {
        this.faults.delete(fault);
        released.resolve();
      },
    };
  }

  /** Make reads of `path`'s contents fail with `message` until `stop` runs. */
  fail(path: string, message: string): { stop(): void } {
    const fault = {
      path,
      before: async () => {
        throw new Error(message);
      },
    };
    this.faults.add(fault);
    return { stop: () => this.faults.delete(fault) };
  }

  /** Add or replace a working copy. Replacing it is a new commit, as an amend in jj would be. */
  save(options: FakeWorkingCopyOptions): FakeWorkingCopy {
    const previous = this.workingCopies.get(options.id);
    // A replacement gets a new commit ID, so the server sees a new head, as it would after an amend.
    const generation = previous
      ? Number.parseInt(previous.selected.commit_id.slice(0, 8), 16) + 1
      : 1;
    const copy: FakeWorkingCopy = {
      workingCopy: {
        id: options.id,
        name: options.name ?? options.id,
        path: `/${options.id}`,
        vcs: "jj",
      },
      bookmark: options.bookmark ?? "feature",
      baseLabel: options.baseLabel ?? "main",
      base: revision("0".repeat(40), "l".repeat(32), "Base"),
      selected: revision(
        generation.toString(16).padStart(8, "0") + "a".repeat(32),
        "k".repeat(32),
        options.description ?? "Change",
      ),
      files: options.files,
      // jj can still read a commit after an amend replaces it.
      amended: previous
        ? { ...previous.amended, [previous.selected.commit_id]: previous.files }
        : {},
      patch: options.patch ?? gitPatch(options.files),
      ...(options.parent && {
        parent: {
          revision: revision(
            generation.toString(16).padStart(8, "0") + "b".repeat(32),
            "m".repeat(32),
            options.parent.description ?? "Parent change",
          ),
          files: options.parent.files,
          patch: gitPatch(options.parent.files),
        },
      }),
    };
    this.workingCopies.set(options.id, copy);
    return copy;
  }

  /**
   * One revision's snapshot: the change as `@`, or its parent as `@-`, each by commit or change ID too.
   */
  async revisionSnapshot(workingCopy: WorkingCopy, selector: string): Promise<LocalSnapshot> {
    const copy = this.find(workingCopy);
    const parent = copy.parent;
    const revisions = parent ? [copy.selected, parent.revision] : [copy.selected];
    if (["@", copy.selected.commit_id, copy.selected.change_id].includes(selector))
      return {
        workingCopy: copy.workingCopy,
        revisions,
        selected: copy.selected,
        patch: copy.patch,
      };
    if (parent && ["@-", parent.revision.commit_id, parent.revision.change_id].includes(selector))
      return {
        workingCopy: copy.workingCopy,
        revisions,
        selected: parent.revision,
        patch: parent.patch,
      };
    throw new Error(`Revision not found: ${selector}`);
  }

  /** The bookmark's changes since its base. The fake has one commit, so this is that commit's diff. */
  async bookmarkSnapshot(
    workingCopy: WorkingCopy,
    bookmark?: string,
    changes = "all",
    baseOverride?: string,
    followWorkingCopy = bookmark === undefined,
  ): Promise<LocalSnapshot> {
    const copy = this.find(workingCopy);
    if (bookmark !== undefined && bookmark !== "" && bookmark !== copy.bookmark)
      throw new Error(`Bookmark not found: ${bookmark}`);
    return {
      workingCopy: copy.workingCopy,
      revisions: [copy.selected],
      selected: copy.selected,
      patch: copy.patch,
      bookmark: copy.bookmark,
      bookmarks: [copy.bookmark],
      base: copy.base,
      baseLabel: copy.baseLabel,
      tip: copy.selected,
      bookmarkTip: copy.selected,
      changes,
      baseOverride,
      followWorkingCopy,
    };
  }

  /** Both versions of one file: the old side at the base, the new side at the commit. */
  async contents(
    workingCopy: WorkingCopy,
    commit: string,
    path: string,
  ): Promise<SnapshotContents> {
    for (const fault of this.faults) if (fault.path === path) await fault.before();
    const copy = this.find(workingCopy);
    const files =
      commit === copy.selected.commit_id
        ? copy.files
        : commit === copy.parent?.revision.commit_id
          ? copy.parent.files
          : copy.amended[commit];
    if (!files) throw new Error(`Revision not found: ${commit}`);
    const file = files[path];
    if (!file) throw new Error(`File not found in this change: ${path}`);
    return {
      oldFile: { name: path, contents: file.before ?? "" },
      newFile: { name: path, contents: file.after ?? "" },
    };
  }

  /** The working copy with this registration's ID. */
  private find(workingCopy: WorkingCopy): FakeWorkingCopy {
    const copy = this.workingCopies.get(workingCopy.id);
    if (!copy) throw new Error(`Working copy not found: ${workingCopy.id}`);
    return copy;
  }
}

/**
 * A Git-style diff of each file's change, as `jj diff --git` writes it.
 *
 * Each hunk keeps three lines of context, and a count of one is omitted from its header, as Git does.
 * I.e. `{ "a.ts": { before: "old\n", after: "new\n" } }` gives `@@ -1 +1 @@` with `-old` and `+new`.
 */
export function gitPatch(files: Record<string, FileChange>): string {
  return Object.entries(files)
    .map(([path, file]) => {
      const header = [`diff --git a/${path} b/${path}`];
      // An added file has no old side, and a deleted file no new side.
      if (file.before === undefined)
        header.push("new file mode 100644", "--- /dev/null", `+++ b/${path}`);
      else if (file.after === undefined)
        header.push("deleted file mode 100644", `--- a/${path}`, "+++ /dev/null");
      else header.push(`--- a/${path}`, `+++ b/${path}`);
      const hunks = structuredPatch(path, path, file.before ?? "", file.after ?? "", "", "", {
        context: 3,
      }).hunks.map(
        (hunk) =>
          `@@ -${range(hunk.oldStart, hunk.oldLines)} +${range(hunk.newStart, hunk.newLines)} @@\n${hunk.lines.join("\n")}\n`,
      );
      return `${header.join("\n")}\n${hunks.join("")}`;
    })
    .join("");
}

/**
 * Each file's text before and after a diff whose hunks cover the whole file, such as `demo.diff`.
 *
 * It is `gitPatch` in reverse: context lines go to both sides, `-` lines to `before` and `+`
 * lines to `after`. A diff with partial hunks would lose the lines between them, so it throws.
 * I.e. `@@ -1,2 +1,2 @@` with ` a`, `-b` and `+c` gives `{ before: "a\nb\n", after: "a\nc\n" }`.
 */
export function filesFromPatch(patch: string): Record<string, FileChange> {
  const files: Record<string, FileChange> = {};
  for (const section of patch.split(/^(?=diff --git )/m).filter(Boolean)) {
    const path = /^diff --git a\/\S+ b\/(\S+)/.exec(section)![1]!;
    const before: string[] = [];
    const after: string[] = [];
    let hunk = false;
    for (const line of section.split("\n")) {
      // Each hunk must start where the previous one ended, so together they cover the file.
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
      if (header) {
        if (!continues(Number(header[1]), before) || !continues(Number(header[2]), after))
          throw new Error(`${path}: a hunk skips lines, so the whole file isn't in the diff`);
        hunk = true;
        continue;
      }
      // Lines before the first hunk are the file's headers, such as `--- a/src/reviews.ts`.
      if (!hunk) continue;
      if (line.startsWith(" ") || line.startsWith("-")) before.push(line.slice(1));
      if (line.startsWith(" ") || line.startsWith("+")) after.push(line.slice(1));
    }
    files[path] = { before: text(before), after: text(after) };
  }
  return files;
}

/** Lines as file text, each ending in a newline. An empty list gives an empty file. */
function text(lines: string[]): string {
  return lines.map((line) => `${line}\n`).join("");
}

/**
 * Whether a hunk side starting at `start` follows the lines read so far.
 *
 * An empty side, such as an added file's old side, starts at line 0 rather than 1.
 */
function continues(start: number, lines: string[]): boolean {
  return start === lines.length + 1 || (start === 0 && lines.length === 0);
}

/**
 * A hunk header's start and count, as Git writes them.
 *
 * Git omits a count of one. An empty side, such as an added file's old side, starts at line 0;
 * jsdiff says 1 there, so the start drops by one. I.e. jsdiff's (1, 0) is `0,0`, and (4, 1) is `4`.
 */
function range(start: number, lines: number): string {
  if (lines === 0) return `${start - 1},0`;
  return lines === 1 ? String(start) : `${start},${lines}`;
}

/** A revision by a fixed author, since no browser test cares who wrote it. */
function revision(commitId: string, changeId: string, description: string): Revision {
  return {
    commit_id: commitId,
    change_id: changeId,
    description,
    author: { name: "Reviewer", email: "reviewer@example.com", timestamp: "2026-10-15T00:00:00Z" },
  };
}
