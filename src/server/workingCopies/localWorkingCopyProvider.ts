import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type {
  GitWorkingTree,
  LocalSnapshot,
  Revision,
  WorkingCopy,
} from "../../shared/workingCopies/workingCopies";
import { runCommand, type RunCommand } from "../daemon/commands";
import { parsePatchFiles } from "@pierre/diffs";
import type { WorkingCopyProvider } from "./workingCopyProvider";
import { GitWorkingCopyProvider } from "./gitWorkingCopyProvider";

/**
 * Reads working copies on this machine with jj, or with Git when the directory isn't a jj
 * workspace.
 */
export class LocalWorkingCopyProvider implements WorkingCopyProvider {
  constructor(private run: RunCommand = runCommand) {}

  /** Resolve a subdirectory to its working-copy root and register it once. */
  async add(path: string, name?: string): Promise<WorkingCopy> {
    const expanded = path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(path);
    const root = await workingCopyRoot(expanded, this.run);
    const entry = {
      id: createHash("sha256").update(root).digest("hex").slice(0, 16),
      name: name?.trim() || basename(root),
      path: root,
    };
    return entry;
  }

  /** Update only the registered workspace, never a parent repository of a moved checkout. */
  async updateStale(workingCopy: WorkingCopy): Promise<void> {
    const cwd = workingCopy.path;
    if (!(await isJjWorkspace(cwd)) || (await realpath(cwd)) !== cwd)
      throw new Error("The registered JJ workspace is no longer at this path.");
    await this.run(["jj", "workspace", "update-stale"], { cwd });
  }

  /** Find immediate JJ/Git children, including Git worktrees whose .git is a file. */
  async discover(path: string): Promise<WorkingCopy[]> {
    const directory = path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(path);
    const found: WorkingCopy[] = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (
        !(await isJjWorkspace(join(directory, entry.name))) &&
        !(await stat(join(directory, entry.name, ".git")).catch(() => undefined))
      )
        continue;
      found.push(await this.add(join(directory, entry.name)));
    }
    return found;
  }

  /** Snapshot once, then render an immutable commit ID so metadata and patch agree. */
  async revisionSnapshot(workingCopy: WorkingCopy, revision: string): Promise<LocalSnapshot> {
    if (!(await isJjWorkspace(workingCopy.path)))
      return new GitWorkingCopyProvider(this.run).revisionSnapshot(workingCopy, revision);
    if (!/^(@-?|[a-z0-9]{4,64})$/.test(revision))
      throw new Error("Choose @, @-, or a revision from the recent list.");
    const options = { cwd: workingCopy.path };
    const template = 'json(self) ++ "\\n"';
    const selected = parseRevisions(
      await this.run(
        ["jj", "log", "--no-graph", "--no-pager", "--color=never", "-r", revision, "-T", template],
        options,
      ),
    );
    if (selected.length !== 1) throw new Error("Revision must identify exactly one commit.");
    const revisions = parseRevisions(
      await this.run(
        [
          "jj",
          "log",
          "--ignore-working-copy",
          "--no-graph",
          "--no-pager",
          "--color=never",
          "--limit",
          "10",
          "-r",
          "ancestors(@, 10) ~ root()",
          "-T",
          template,
        ],
        options,
      ),
    );
    const patch = await this.run(
      [
        "jj",
        "diff",
        "--ignore-working-copy",
        "--no-pager",
        "--color=never",
        "--git",
        "--ignore-all-space",
        "--context",
        "5",
        "-r",
        selected[0].commit_id,
      ],
      options,
    );
    const bookmark = (
      await this.run(
        [
          "jj",
          "log",
          "--ignore-working-copy",
          "--no-graph",
          "--no-pager",
          "--color=never",
          "-r",
          selected[0].commit_id,
          "-T",
          'bookmarks.map(|b| b.name()).join(", ")',
        ],
        options,
      )
    ).trim();
    return {
      workingCopy,
      isWorkingCopy: revision === "@",
      revisions,
      selected: selected[0],
      patch: omitHeaderOnlyFiles(patch),
      bookmark,
    };
  }

  /**
   * The old and new source of one file at `commit`, for the context lines its diff left out.
   *
   * It reads both from one jj diff with unlimited context, against `base` or the commit's parents,
   * so the source matches the commit the diff showed. A Git working copy reads through Git instead.
   */
  async contents(
    workingCopy: WorkingCopy,
    commit: string,
    path: string,
    base?: string,
    workingTree?: GitWorkingTree,
  ) {
    if (!(await isJjWorkspace(workingCopy.path)))
      return new GitWorkingCopyProvider(this.run).contents(
        workingCopy,
        commit,
        path,
        base,
        workingTree,
      );
    if (!/^[a-f0-9]{40,64}$/.test(commit)) throw new Error("Invalid commit");
    if (base && !/^[a-f0-9]{40,64}$/.test(base)) throw new Error("Invalid base commit");
    // A full-context diff uses JJ's merged parent tree, including merge commits.
    const patch = await this.run(
      [
        "jj",
        "diff",
        "--ignore-working-copy",
        "--no-pager",
        "--color=never",
        "--git",
        "--context",
        "2147483647",
        ...(base ? ["--from", base, "--to", commit] : ["-r", commit]),
        "--",
        `root-file:${path}`,
      ],
      { cwd: workingCopy.path },
    );
    const file = parsePatchFiles(patch)
      .flatMap((entry) => entry.files)
      .find((entry) => entry.name === path);
    if (!file) throw new Error("File not found in this revision");
    return {
      oldFile: { name: file.prevName ?? path, contents: file.deletionLines.join("") },
      newFile: { name: path, contents: file.additionLines.join("") },
    };
  }

  /**
   * Resolve a bookmark range once so the patch and later source requests use identical trees.
   *
   * Inferred reviews follow unbookmarked work above their bookmark. Explicit selections
   * stop at the bookmark; refreshing an inferred review preserves its original base policy.
   */
  async bookmarkSnapshot(
    workingCopy: WorkingCopy,
    bookmark?: string,
    changes = "all",
    baseOverride?: string,
    followWorkingCopy = bookmark === undefined,
  ): Promise<LocalSnapshot> {
    if (!(await isJjWorkspace(workingCopy.path)))
      return new GitWorkingCopyProvider(this.run).bookmarkSnapshot(
        workingCopy,
        bookmark,
        changes,
        baseOverride,
        followWorkingCopy,
      );
    const run = this.run;
    const options = { cwd: workingCopy.path };

    /** Resolve revsets generated here, never arbitrary user-supplied expressions. */
    async function revisions(expression: string, snapshot = false): Promise<Revision[]> {
      return parseRevisions(
        await run(
          [
            "jj",
            "log",
            ...(snapshot ? [] : ["--ignore-working-copy"]),
            "--no-graph",
            "--no-pager",
            "--color=never",
            "-r",
            expression,
            "-T",
            'json(self) ++ "\\n"',
          ],
          options,
        ),
      );
    }

    const [working] = await revisions("@", true);
    const bookmarks = (
      await run(
        ["jj", "bookmark", "list", "--ignore-working-copy", "-T", 'if(!remote, name ++ "\\n")'],
        options,
      )
    )
      .trim()
      .split("\n")
      .filter(Boolean);
    if (bookmark === undefined) {
      const attached = (
        await run(
          [
            "jj",
            "log",
            "--ignore-working-copy",
            "--no-graph",
            "-r",
            working.commit_id,
            "-T",
            'bookmarks.map(|b| b.name()).join("\\n")',
          ],
          options,
        )
      )
        .trim()
        .split("\n");
      bookmark = bookmarks.find((name) => attached.includes(name)) || "";
      if (!bookmark) {
        // `jj new` commonly leaves an unbookmarked @ above the work being reviewed.
        // Infer only a unique parent bookmark; merge parents and aliases can be ambiguous.
        const parents = await revisions(`parents(${working.commit_id})`);
        // Trunk is the base of new work, not a feature bookmark to review instead of @.
        if (
          parents.length === 1 &&
          !(await revisions(`${parents[0].commit_id} & ancestors(trunk())`)).length
        ) {
          const names = (
            await run(
              [
                "jj",
                "log",
                "--ignore-working-copy",
                "--no-graph",
                "-r",
                parents[0].commit_id,
                "-T",
                'bookmarks.map(|b| b.name()).join("\\n")',
              ],
              options,
            )
          )
            .trim()
            .split("\n");
          const candidates = bookmarks.filter((name) => names.includes(name));
          if (candidates.length === 1) bookmark = candidates[0];
        }
      }
    }
    if (bookmark && !bookmarks.includes(bookmark)) throw new Error("Bookmark not found");
    const tips = bookmark
      ? await revisions(`bookmarks(exact:${JSON.stringify(bookmark)})`)
      : [working];
    if (tips.length !== 1)
      throw new Error("Bookmark must identify one commit; resolve its conflict first");
    const bookmarkTip = tips[0];
    let tip = bookmarkTip;
    if (followWorkingCopy && bookmark && working.commit_id !== bookmarkTip.commit_id) {
      const ancestor = await revisions(
        `${bookmarkTip.commit_id} & ancestors(${working.commit_id})`,
      );
      if (ancestor.length === 1) {
        const range = `${bookmarkTip.commit_id}..${working.commit_id}`;
        const named = await revisions(`(${range}) & bookmarks()`);
        // A new bookmark denotes another review. Empty jj-new commits alone do not
        // move the snapshot, but an agent's edits on @ must become visible on refresh.
        if (!named.length && (await revisions(`(${range}) ~ empty()`)).length) tip = working;
      }
    }
    // In a linear stack, the maximal bookmarked ancestor is the parent review.
    // Multiple incomparable ancestors (a merge) have no unambiguous parent bookmark.
    const forks = await revisions(
      `heads(ancestors(${bookmarkTip.commit_id}) & ancestors(trunk()))`,
    );
    if (forks.length !== 1) throw new Error("Cannot infer an unambiguous trunk fork point");
    const parents = baseOverride
      ? []
      : await revisions(
          `heads((ancestors(${bookmarkTip.commit_id}) ~ ${bookmarkTip.commit_id}) & bookmarks() & descendants(${forks[0].commit_id}))`,
        );
    const baseExpression = baseOverride
      ? baseOverride === "@" || baseOverride === "@-"
        ? baseOverride
        : JSON.stringify(baseOverride)
      : `heads(ancestors(${bookmarkTip.commit_id}) & ancestors(trunk()))`;
    const targets =
      !baseOverride && parents.length === 1 ? parents : await revisions(baseExpression);
    if (targets.length !== 1) throw new Error("Choose a base that identifies exactly one commit");
    // A base branch may have advanced since this work forked. Compare from the common
    // ancestor so unrelated upstream changes do not appear as reversions in this review.
    const bases = baseOverride
      ? await revisions(`heads(ancestors(${tip.commit_id}) & ancestors(${targets[0].commit_id}))`)
      : targets;
    if (bases.length !== 1) throw new Error("Choose a base that identifies exactly one commit");
    const base = bases[0];
    const parentNames =
      !baseOverride && parents.length === 1
        ? (
            await run(
              [
                "jj",
                "log",
                "--ignore-working-copy",
                "--no-graph",
                "-r",
                base.commit_id,
                "-T",
                'bookmarks.map(|b| b.name()).join(", ")',
              ],
              options,
            )
          ).trim()
        : "";
    const baseLabel = baseOverride || parentNames || "trunk";
    const commits = await revisions(`${base.commit_id}..${tip.commit_id}`);

    // `jj commit` leaves an empty @. A reviewer can approve the whole stack before
    // the author creates a bookmark on @- and pushes it. Keep @ as the tip, but let
    // that exact parent identify the PR too. A one-commit range excludes the parent.
    let emptyWorkingCopyParent: string | undefined;
    if (!bookmark && commits.length > 1) {
      // A merge has no single parent to publish. A bookmark or trunk marks a separate review boundary.
      const [parent] = await revisions(
        `parents(${working.commit_id} & empty() ~ merges() ~ bookmarks()) ~ bookmarks() ~ ancestors(trunk())`,
      );
      emptyWorkingCopyParent = parent?.commit_id;
    }

    const selected =
      changes === "all"
        ? tip
        : commits.find((entry) => entry.change_id === changes || entry.commit_id === changes);
    if (!selected) throw new Error("Selected commit is not in this bookmark range");
    const patch = await run(
      [
        "jj",
        "diff",
        "--ignore-working-copy",
        "--no-pager",
        "--color=never",
        "--git",
        "--ignore-all-space",
        "--context",
        "5",
        ...(changes === "all"
          ? ["--from", base.commit_id, "--to", tip.commit_id]
          : ["-r", selected.commit_id]),
      ],
      options,
    );
    // Include the chosen base policy, not its moving commit ID, in durable range progress.
    const reviewKey =
      changes === "all"
        ? createHash("sha256")
            .update(
              JSON.stringify([
                bookmark ? `bookmark:${bookmark}` : "wip",
                baseOverride || `auto:${baseLabel}`,
              ]),
            )
            .digest("hex")
        : selected.change_id;
    return {
      workingCopy,
      isWorkingCopy: selected.commit_id === working.commit_id,
      revisions: commits,
      selected,
      patch: omitHeaderOnlyFiles(patch),
      bookmark,
      bookmarks,
      base,
      baseLabel,
      tip,
      bookmarkTip,
      emptyWorkingCopyParent,
      changes,
      baseOverride,
      reviewKey,
      followWorkingCopy,
    };
  }
}

/**
 * The root of the working copy that contains `path`.
 *
 * Walking up from `path`, a jj workspace wins, even one colocated with Git. A `.git` found first
 * means a Git repository, such as a nested one or a linked worktree, and Git names its root.
 */
export async function workingCopyRoot(path: string, run: RunCommand = runCommand): Promise<string> {
  let directory = await realpath(path);
  while (true) {
    if (await isJjWorkspace(directory))
      return realpath((await run(["jj", "root", "--no-pager"], { cwd: directory })).trim());
    if (await stat(join(directory, ".git")).catch(() => undefined)) break;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return realpath((await run(["git", "rev-parse", "--show-toplevel"], { cwd: path })).trim());
}

/** A JJ workspace can have either a colocated or an external Git object store. */
async function isJjWorkspace(path: string): Promise<boolean> {
  return Boolean((await stat(join(path, ".jj")).catch(() => undefined))?.isDirectory());
}

/** Remove empty file entries left behind by JJ's native whitespace filtering. */
function omitHeaderOnlyFiles(patch: string): string {
  // JJ -w still emits ordinary file headers when every edit was whitespace.
  // Keep hunks, binary changes, renames, and modes; do not re-diff native output.
  return patch
    .split(/(?=^diff --git )/m)
    .filter((file) =>
      file.split("\n").some((line) => !/^(?:diff --git |index |--- |\+\+\+ |$)/.test(line)),
    )
    .join("");
}

/** JJ emits one JSON object per revision; descriptions can contain arbitrary newlines. */
function parseRevisions(text: string): Revision[] {
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
