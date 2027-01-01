import type { Storage } from "../database/storage";
import type {
  GitWorkingTree,
  LocalSnapshot,
  WorkingCopy,
  WorkingFile,
  WorkingFileWrite,
} from "../../shared/workingCopies/workingCopies";
import { runCommand, type RunCommand } from "../daemon/commands";
import { LocalWorkingCopyProvider } from "./localWorkingCopyProvider";
import type { WorkingCopyProvider } from "./workingCopyProvider";
import { readWorkingFile, writeWorkingFile } from "./workingFiles";
import {
  deleteWorkingCopy,
  queryWorkingCopies,
  upsertWorkingCopy,
  queryWorkingCopyById,
} from "../stores/workingCopyStore";
import {
  deleteWorkingTreesBefore,
  queryWorkingTreeJson,
  upsertWorkingTree,
} from "../stores/gitWorkingTreeStore";

/**
 * How long a Git working tree's file stamps stay readable after its last load.
 *
 * A browser tab or agent session that shows the working tree reads files with these stamps. Each
 * edit makes a new `worktree:` version, so a working copy collects many versions over time.
 */
const workingTreeExpiryMs = 7 * 86400_000;

/** The registered working copies, saved in SQLite, read through a working-copy provider. */
export class WorkingCopies {
  private local: LocalWorkingCopyProvider;
  private provider: WorkingCopyProvider;

  constructor(
    private storage: Storage,
    run: RunCommand = runCommand,
    provider?: WorkingCopyProvider,
  ) {
    this.local = new LocalWorkingCopyProvider(run);
    this.provider = provider ?? this.local;
  }

  /** Read the registry without contacting its source provider. */
  async list(): Promise<WorkingCopy[]> {
    return queryWorkingCopies(this.storage.db);
  }

  /** Local registration resolves paths before committing; no database lock spans a source command. */
  async add(path: string, name?: string): Promise<WorkingCopy> {
    const entry = await this.local.add(path, name);
    upsertWorkingCopy(this.storage.db, entry);
    return entry;
  }

  /** Removing a registration does not delete accepted reviews or touch the source directory. */
  async remove(id: string): Promise<void> {
    deleteWorkingCopy(this.storage.db, id);
  }

  /** Apply a pending JJ workspace update only at the reader's request. */
  async updateStale(id: string): Promise<void> {
    await this.local.updateStale(this.workingCopy(id));
  }

  /** Discovery is a local operation, limited to immediate children of the selected directory. */
  async discover(path: string): Promise<WorkingCopy[]> {
    const entries = await this.local.discover(path);
    this.storage.db.transaction(() => {
      for (const entry of entries) upsertWorkingCopy(this.storage.db, entry);
    })();
    return entries;
  }

  /** Resolve selectors at the provider; the server owns acceptance of the returned snapshot. */
  async revisionSnapshot(id: string, revision: string): Promise<LocalSnapshot> {
    return this.accept(id, await this.provider.revisionSnapshot(this.workingCopy(id), revision));
  }

  /**
   * A snapshot of a bookmark's changes, or of `@` when `bookmark` is undefined.
   *
   * `changes` selects commits, `baseOverride` replaces the base, and `followWorkingCopy` follows
   * the working copy's edits; the provider applies them.
   */
  async bookmarkSnapshot(
    id: string,
    bookmark?: string,
    changes = "all",
    baseOverride?: string,
    followWorkingCopy = bookmark === undefined,
  ): Promise<LocalSnapshot> {
    return this.accept(
      id,
      await this.provider.bookmarkSnapshot(
        this.workingCopy(id),
        bookmark,
        changes,
        baseOverride,
        followWorkingCopy,
      ),
    );
  }

  /** Committed sources are pinned; live Git sources must still match their recorded file stamps. */
  async contents(id: string, commit: string, path: string, base?: string) {
    // Only the server's recorded stamps count, never filesystem coordinates from the caller.
    const json = commit.startsWith("worktree:")
      ? queryWorkingTreeJson(this.storage.db, id, commit)
      : undefined;
    const workingTree = json === undefined ? undefined : (JSON.parse(json) as GitWorkingTree);
    return this.provider.contents(this.workingCopy(id), commit, path, base, workingTree);
  }

  /** The text of one file as it is on disk now, for the in-browser editor. */
  async readFile(id: string, path: string): Promise<WorkingFile> {
    return readWorkingFile(this.storage, this.workingCopy(id), path);
  }

  /** Overwrite one file on disk, unless it no longer has the contents with `hash`. */
  async writeFile(
    id: string,
    path: string,
    contents: string,
    hash: string,
  ): Promise<WorkingFileWrite> {
    return writeWorkingFile(this.storage, this.workingCopy(id), path, contents, hash);
  }

  /** A request selects a registered identity, never an arbitrary provider path. */
  private workingCopy(id: string): WorkingCopy {
    const workingCopy = queryWorkingCopyById(this.storage.db, id);
    if (!workingCopy) throw new Error("Working copy not found. Add it from the dashboard.");
    return workingCopy;
  }

  /**
   * Check that a provider's snapshot is for `workingCopy`, and record its Git working tree.
   *
   * A provider result cannot select another working copy's review namespace. A live Git snapshot's
   * `selected.commit_id` is a `worktree:` version, and `contents` reads files with its stamps.
   */
  private accept(workingCopy: string, snapshot: LocalSnapshot): LocalSnapshot {
    if (snapshot.workingCopy.id !== workingCopy)
      throw new Error("Snapshot belongs to another working copy.");
    const workingTree = snapshot.workingTree;
    if (workingTree) {
      const now = Date.now();
      this.storage.db.transaction(() => {
        upsertWorkingTree(
          this.storage.db,
          workingCopy,
          snapshot.selected.commit_id,
          JSON.stringify(workingTree),
          now,
        );
        deleteWorkingTreesBefore(this.storage.db, workingCopy, now - workingTreeExpiryMs);
      })();
    }
    return snapshot;
  }
}
