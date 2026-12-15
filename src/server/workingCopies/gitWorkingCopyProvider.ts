import { createHash } from "node:crypto";
import { lstat, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { parsePatchFiles } from "@pierre/diffs";
import type {
  GitFileStamp,
  GitWorkingTree,
  LocalSnapshot,
  Revision,
  WorkingCopy,
} from "../../shared/workingCopies/workingCopies";
import { runCommand, type RunCommand } from "../daemon/commands";
import type { WorkingCopyProvider } from "./workingCopyProvider";

const diffOptions = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--find-renames",
  "--ignore-all-space",
  "--unified=5",
];
/** The working tree no longer matches the snapshot the reader saw. */
export class StaleWorkingTree extends Error {
  constructor() {
    super("The Git working copy changed. Refresh the review before loading context or commenting.");
  }
}

// Even read commands can refresh the index or fetch missing objects in a partial clone.
const gitReadEnvironment = { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" };

/** Read native Git diffs without creating commits, objects, refs, or a private index. */
export class GitWorkingCopyProvider implements WorkingCopyProvider {
  constructor(private run: RunCommand = runCommand) {}

  /** @ reviews all local changes against HEAD; @- reviews HEAD's commit diff. */
  async revisionSnapshot(workingCopy: WorkingCopy, revision: string): Promise<LocalSnapshot> {
    const head = await this.head(workingCopy);
    const revisions = head ? await this.log(workingCopy, ["--max-count=10", head.commit_id]) : [];
    const bookmark = await this.branch(workingCopy);
    if (revision === "@" || revision === workingTreeReviewKey(workingCopy)) {
      const working = await this.workingReview(workingCopy, head?.commit_id);
      if (working.workingTree.head !== head?.commit_id || working.workingTree.branch !== bookmark)
        throw new StaleWorkingTree();
      return { ...working, revisions, bookmark };
    }
    const selected = await this.revision(
      workingCopy,
      await this.resolve(workingCopy, revision === "@-" ? "HEAD" : revision),
    );
    return {
      workingCopy: gitWorkingCopy(workingCopy),
      selected,
      revisions,
      patch: await this.patch(
        workingCopy,
        selected.commit_id,
        await this.parent(workingCopy, selected.commit_id),
      ),
      bookmark,
      reviewKey: createHash("sha256").update(selected.change_id).digest("hex"),
    };
  }

  /**
   * Compare a branch with its fork point, keeping explicit selections separate from local edits.
   *
   * The empty bookmark is the agent's working-copy scope. Inferred branches follow local
   * edits too, while explicit branch names use only their committed tip.
   */
  async bookmarkSnapshot(
    workingCopy: WorkingCopy,
    bookmark?: string,
    changes = "all",
    baseOverride?: string,
    followWorkingCopy = bookmark === undefined,
  ): Promise<LocalSnapshot> {
    const options = { cwd: workingCopy.path, env: gitReadEnvironment };
    const bookmarks = (
      await this.run(["git", "for-each-ref", "--format=%(refname:short)", "refs/heads/"], options)
    )
      .trim()
      .split("\n")
      .filter(Boolean);
    const current = await this.branch(workingCopy);
    bookmark ??= current;
    const head = await this.head(workingCopy);
    if (bookmark && !bookmarks.includes(bookmark) && (head || bookmark !== current))
      throw new Error("Branch not found");
    const bookmarkTip =
      bookmark && head
        ? await this.revision(
            workingCopy,
            await this.resolve(workingCopy, `refs/heads/${bookmark}`),
          )
        : head;
    const target = baseOverride
      ? {
          id: await this.resolve(workingCopy, baseOverride === "@-" ? "HEAD" : baseOverride),
          label: baseOverride,
        }
      : await this.defaultBase(workingCopy, bookmarkTip);
    const baseId =
      target.id && bookmarkTip
        ? (await this.run(["git", "merge-base", bookmarkTip.commit_id, target.id], options)).trim()
        : target.id;
    const base = baseId ? await this.revision(workingCopy, baseId) : undefined;
    const commits = bookmarkTip
      ? await this.log(workingCopy, [
          baseId ? `${baseId}..${bookmarkTip.commit_id}` : bookmarkTip.commit_id,
        ])
      : [];
    const live = !bookmarkTip || !bookmark || (followWorkingCopy && bookmark === current);
    const working = live
      ? await this.workingReview(workingCopy, changes === "all" ? baseId : head?.commit_id)
      : undefined;
    if (
      working &&
      (working.workingTree.head !== head?.commit_id || working.workingTree.branch !== current)
    )
      throw new StaleWorkingTree();
    const revisions = working ? [working.selected, ...commits] : commits;
    const tip = working?.selected ?? bookmarkTip!;
    const selected =
      changes === "all"
        ? tip
        : revisions.find((entry) => entry.change_id === changes || entry.commit_id === changes);
    if (!selected) throw new Error("Selected commit is not in this branch range");
    const workingTree = working && selected === working.selected ? working.workingTree : undefined;
    const patch =
      working && selected === working.selected
        ? working.patch
        : await this.patch(
            workingCopy,
            selected.commit_id,
            changes === "all" ? baseId : await this.parent(workingCopy, selected.commit_id),
          );
    const reviewKey = createHash("sha256")
      .update(
        changes === "all"
          ? JSON.stringify([
              bookmark ? `branch:${bookmark}` : "wip",
              baseOverride || `auto:${target.label}`,
            ])
          : selected.change_id,
      )
      .digest("hex");
    return {
      workingCopy: gitWorkingCopy(workingCopy),
      revisions,
      selected,
      patch,
      bookmark,
      bookmarks,
      base,
      baseLabel: target.label,
      tip,
      bookmarkTip: bookmarkTip ?? tip,
      changes,
      baseOverride,
      reviewKey,
      followWorkingCopy,
      isWorkingCopy: Boolean(workingTree),
      workingTree,
    };
  }

  /**
   * Read committed blobs or live files whose metadata still matches the displayed diff.
   *
   * A live version is only a stale-read token, not a Git commit or retained file contents.
   */
  async contents(
    workingCopy: WorkingCopy,
    commit: string,
    path: string,
    base?: string,
    workingTree?: GitWorkingTree,
  ) {
    if (commit.startsWith("worktree:")) {
      if (
        !workingTree ||
        workingVersion(workingTree) !== commit ||
        (base && base !== workingTree.base)
      )
        throw new StaleWorkingTree();
      return this.workingContents(workingCopy, workingTree, path);
    }
    if (!/^[a-f0-9]{40,64}$/.test(commit)) throw new Error("Invalid commit");
    if (base && !/^[a-f0-9]{40,64}$/.test(base)) throw new Error("Invalid base commit");
    const from = base ?? (await this.parent(workingCopy, commit));
    const options = { cwd: workingCopy.path, env: gitReadEnvironment };
    const names = (
      await this.run(
        [
          "git",
          ...(from
            ? ["diff", from, commit]
            : ["diff-tree", "--root", "--no-commit-id", "-r", commit]),
          "--name-status",
          "-z",
          "--find-renames",
          "--",
        ],
        options,
      )
    ).split("\0");
    let change: { status: string; previous: string } | undefined;
    for (let index = 0; index < names.length - 1;) {
      const status = names[index++];
      const old = names[index++];
      const next = /^[RC]/.test(status) ? names[index++] : old;
      if (next === path) change = { status, previous: old };
    }
    if (!change) throw new Error("File not found in this revision");
    // Pure renames have no hunks even with unlimited diff context, so read the blobs directly.
    const oldContents =
      change.status === "A"
        ? ""
        : await this.run(["git", "show", "--no-textconv", `${from}:${change.previous}`], options);
    const newContents =
      change.status === "D"
        ? ""
        : await this.run(["git", "show", "--no-textconv", `${commit}:${path}`], options);
    return {
      oldFile: { name: change.previous, contents: oldContents },
      newFile: { name: path, contents: newContents },
    };
  }

  /** Resolve refs as data, never as command-line switches or arbitrary Git expressions. */
  private async resolve(workingCopy: WorkingCopy, revision: string): Promise<string> {
    if (!revision || revision.startsWith("-") || /[\s\0]/.test(revision))
      throw new Error("Choose @, @-, a Git ref, or a commit ID.");
    return (
      await this.run(["git", "rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`], {
        cwd: workingCopy.path,
        env: gitReadEnvironment,
      })
    ).trim();
  }

  /** An unborn branch has no HEAD to include in its working-tree review. */
  private async head(workingCopy: WorkingCopy): Promise<Revision | undefined> {
    const id = await this.headId(workingCopy);
    return id ? this.revision(workingCopy, id) : undefined;
  }

  /** HEAD changes can invalidate a live diff without changing a file's timestamps. */
  private async headId(workingCopy: WorkingCopy): Promise<string | undefined> {
    return (
      (
        await this.run(["git", "rev-parse", "--verify", "--quiet", "HEAD"], {
          cwd: workingCopy.path,
          env: gitReadEnvironment,
        }).catch(() => "")
      ).trim() || undefined
    );
  }

  /** Detached HEAD has no branch name. */
  private async branch(workingCopy: WorkingCopy): Promise<string> {
    return (
      await this.run(["git", "symbolic-ref", "--quiet", "--short", "HEAD"], {
        cwd: workingCopy.path,
        env: gitReadEnvironment,
      }).catch(() => "")
    ).trim();
  }

  /** Read descriptions as NUL-delimited records so multiline messages remain intact. */
  private async log(workingCopy: WorkingCopy, revisions: string[]): Promise<Revision[]> {
    const output = await this.run(
      [
        "git",
        "log",
        "--no-show-signature",
        "--format=%H%x00%an%x00%ae%x00%aI%x00%B%x00",
        ...revisions,
        "--",
      ],
      { cwd: workingCopy.path, env: gitReadEnvironment },
    );
    const fields = output.split("\0");
    const result: Revision[] = [];
    for (let index = 0; index + 4 < fields.length; index += 5) {
      const id = fields[index].trim();
      result.push({
        commit_id: id,
        change_id: id,
        author: { name: fields[index + 1], email: fields[index + 2], timestamp: fields[index + 3] },
        description: fields[index + 4],
      });
    }
    return result;
  }

  /** Read exactly one immutable commit. */
  private async revision(workingCopy: WorkingCopy, commit: string): Promise<Revision> {
    return (await this.log(workingCopy, ["--max-count=1", commit]))[0];
  }

  /** Git commit diffs compare with the first parent; root commits have no base. */
  private async parent(workingCopy: WorkingCopy, commit: string): Promise<string | undefined> {
    return (
      await this.run(["git", "rev-list", "--parents", "--max-count=1", commit], {
        cwd: workingCopy.path,
        env: gitReadEnvironment,
      })
    )
      .trim()
      .split(" ")[1];
  }

  /** Prefer the local default branch, without fetching or requiring a configured remote. */
  private async defaultBase(
    workingCopy: WorkingCopy,
    head?: Revision,
  ): Promise<{ id?: string; label: string }> {
    for (const name of ["refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"]) {
      const id = await this.resolve(workingCopy, name).catch(() => undefined);
      if (id) return { id, label: name.replace(/^refs\/(heads|remotes)\//, "") };
    }
    const parent = head ? await this.parent(workingCopy, head.commit_id) : undefined;
    return { id: parent, label: parent ? "HEAD^" : "empty tree" };
  }

  /** Native Git whitespace filtering keeps formatting-only files out of the review. */
  private async patch(workingCopy: WorkingCopy, commit: string, base?: string): Promise<string> {
    return this.run(
      [
        "git",
        ...(base
          ? ["diff", base, commit]
          : ["diff-tree", "--root", "--no-commit-id", "--patch", commit]),
        ...diffOptions,
        "--",
      ],
      { cwd: workingCopy.path, env: gitReadEnvironment },
    );
  }

  /** Read the actual per-worktree index's stamp, without updating or copying it. */
  private async indexStamp(workingCopy: WorkingCopy): Promise<GitFileStamp | null> {
    const index = (
      await this.run(["git", "rev-parse", "--path-format=absolute", "--git-path", "index"], {
        cwd: workingCopy.path,
        env: gitReadEnvironment,
      })
    ).trim();
    return fileStamp(index);
  }

  /**
   * Generate a native working-tree diff and remember only file timestamps and sizes.
   *
   * Check before and after reading so edits during diff generation cannot be accepted as
   * fresh context. Untracked files use Git's no-index diff, which returns 1 for differences.
   */
  private async workingReview(
    workingCopy: WorkingCopy,
    base?: string,
  ): Promise<LocalSnapshot & { workingTree: GitWorkingTree }> {
    const options = { cwd: workingCopy.path, env: gitReadEnvironment };
    const head = await this.headId(workingCopy);
    const branch = await this.branch(workingCopy);
    const index = await this.indexStamp(workingCopy);
    const untracked = splitPaths(
      await this.run(["git", "ls-files", "--others", "--exclude-standard", "-z"], options),
    );
    const tracked = splitPaths(
      await this.run(
        [
          "git",
          ...(base ? ["diff", "--name-only", "-z", base, "--"] : ["ls-files", "--cached", "-z"]),
        ],
        options,
      ),
    );
    const paths = [...new Set([...tracked, ...untracked])].sort();
    const stamps = new Map(
      await Promise.all(
        paths.map(async (path) => [path, await fileStamp(join(workingCopy.path, path))] as const),
      ),
    );
    let patch = base ? await this.run(["git", "diff", base, ...diffOptions, "--"], options) : "";
    for (const path of base ? untracked : paths) {
      if (!stamps.get(path)) continue;
      patch += await this.run(
        ["git", "diff", "--no-index", ...diffOptions, "--", "/dev/null", path],
        { ...options, allowedExitCodes: [1] },
      );
    }
    const files = Object.fromEntries(
      parsePatchFiles(patch, undefined, true)
        .flatMap((entry) => entry.files)
        .map((file) => [
          file.name,
          {
            stamp: stamps.get(file.name) ?? null,
            oldPath: file.prevName ?? file.name,
            added: file.type === "new",
            deleted: file.type === "deleted",
          },
        ]),
    );
    const workingTree: GitWorkingTree = { head, branch, index, base, files };
    await this.checkWorkingTree(workingCopy, workingTree, Object.keys(files));
    const selected: Revision = {
      commit_id: workingVersion(workingTree),
      change_id: workingTreeReviewKey(workingCopy),
      description: "Working tree changes",
      author: { name: "", email: "", timestamp: "" },
    };
    return {
      workingCopy: gitWorkingCopy(workingCopy),
      selected,
      revisions: [],
      patch,
      isWorkingCopy: true,
      workingTree,
      reviewKey: selected.change_id,
    };
  }

  /** Reject stale live context without invalidating unrelated file reads. */
  private async checkWorkingTree(
    workingCopy: WorkingCopy,
    workingTree: GitWorkingTree,
    paths: string[],
  ): Promise<void> {
    if (
      (await this.headId(workingCopy)) !== workingTree.head ||
      (await this.branch(workingCopy)) !== workingTree.branch ||
      !sameStamp(await this.indexStamp(workingCopy), workingTree.index)
    )
      throw new StaleWorkingTree();
    for (const path of paths) {
      if (!sameStamp(await fileStamp(join(workingCopy.path, path)), workingTree.files[path].stamp))
        throw new StaleWorkingTree();
    }
  }

  /** Live source reads are guarded on both sides so an edit during readFile also fails safely. */
  private async workingContents(
    workingCopy: WorkingCopy,
    workingTree: GitWorkingTree,
    path: string,
  ) {
    if (!Object.hasOwn(workingTree.files, path)) throw new Error("File not found in this review");
    await this.checkWorkingTree(workingCopy, workingTree, [path]);
    const file = workingTree.files[path];
    try {
      const oldContents =
        file.added || !workingTree.base
          ? ""
          : await this.run(
              ["git", "show", "--no-textconv", `${workingTree.base}:${file.oldPath}`],
              { cwd: workingCopy.path, env: gitReadEnvironment },
            );
      const newContents = file.deleted
        ? ""
        : await workingFileContents(join(workingCopy.path, path));
      return {
        oldFile: { name: file.oldPath, contents: oldContents },
        newFile: { name: path, contents: newContents },
      };
    } finally {
      await this.checkWorkingTree(workingCopy, workingTree, [path]);
    }
  }
}

/** Old registry rows need no migration; reviews carry the backend used for their labels. */
function gitWorkingCopy(workingCopy: WorkingCopy): WorkingCopy {
  return { ...workingCopy, vcs: "git" };
}

/**
 * The review key for Git working-tree changes.
 *
 * It follows the working copy until the reader starts a new review.
 */
function workingTreeReviewKey(workingCopy: WorkingCopy): string {
  return createHash("sha256").update(`git-working-copy:${workingCopy.id}`).digest("hex");
}

/** This token detects stale reads; it does not name a Git object or preserve old contents. */
function workingVersion(workingTree: GitWorkingTree): string {
  return `worktree:${createHash("sha256").update(JSON.stringify(workingTree)).digest("hex")}`;
}

/** NUL-delimited Git paths can include whitespace and newlines. */
function splitPaths(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

/** Missing files are part of a deletion; permission and other filesystem errors stay visible. */
async function fileStamp(path: string): Promise<GitFileStamp | null> {
  try {
    const stat = await lstat(path);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Detect normal editor writes without hashing or archiving file contents. */
function sameStamp(left: GitFileStamp | null, right: GitFileStamp | null): boolean {
  return left?.mtimeMs === right?.mtimeMs && left?.size === right?.size;
}

/** Git diffs a symlink's target text, not the contents of the file it points to. */
async function workingFileContents(path: string): Promise<string> {
  return (await lstat(path)).isSymbolicLink() ? readlink(path) : readFile(path, "utf8");
}
