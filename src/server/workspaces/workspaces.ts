import type { Storage } from "../database/storage";
import type { WorkingCopy, LocalSnapshot } from "../../shared/types";
import { runCommand, type RunCommand } from "../daemon/commands";
import { LocalWorkspaceProvider } from "./localWorkspaceProvider";
import type { WorkspaceProvider } from "./workspaceProvider";
import { acceptSnapshot, readWorkingTree } from "../reviews/reviewSnapshots";
import {
  deleteWorkspace,
  queryWorkspaces,
  upsertWorkspace,
  queryWorkspaceById,
} from "./workspaceStore";

/** Own registrations centrally and route source operations through a working-copy provider. */
export class Workspaces {
  private local: LocalWorkspaceProvider;
  private provider: WorkspaceProvider;

  constructor(
    private storage: Storage,
    run: RunCommand = runCommand,
    provider?: WorkspaceProvider,
  ) {
    this.local = new LocalWorkspaceProvider(run);
    this.provider = provider ?? this.local;
  }

  /** Read the registry without contacting its source provider. */
  async list(): Promise<WorkingCopy[]> {
    return queryWorkspaces(this.storage.db);
  }

  /** Local registration resolves paths before committing; no database lock spans a source command. */
  async add(path: string, name?: string): Promise<WorkingCopy> {
    const entry = await this.local.add(path, name);
    upsertWorkspace(this.storage.db, entry);
    return entry;
  }

  /** Removing a registration does not delete accepted reviews or touch the source directory. */
  async remove(id: string): Promise<void> {
    deleteWorkspace(this.storage.db, id);
  }

  /** Discovery is a local operation, limited to immediate children of the selected directory. */
  async discover(path: string): Promise<WorkingCopy[]> {
    const entries = await this.local.discover(path);
    this.storage.db.transaction(() => {
      for (const entry of entries) upsertWorkspace(this.storage.db, entry);
    })();
    return entries;
  }

  /** Resolve selectors at the provider; the server owns acceptance of the returned snapshot. */
  async revisionSnapshot(id: string, revision: string): Promise<LocalSnapshot> {
    return this.accept(id, await this.provider.revisionSnapshot(this.workspace(id), revision));
  }

  /** Preserve bookmark and base selection semantics across the provider boundary. */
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
        this.workspace(id),
        bookmark,
        changes,
        baseOverride,
        followWorkingCopy,
      ),
    );
  }

  /** Committed sources are pinned; live Git sources must still match their recorded file stamps. */
  async contents(id: string, commit: string, path: string, base?: string) {
    const workingTree = commit.startsWith("worktree:")
      ? readWorkingTree(this.storage.db, id, commit)
      : undefined;
    return this.provider.contents(this.workspace(id), commit, path, base, workingTree);
  }

  /** A request selects a registered identity, never an arbitrary provider path. */
  private workspace(id: string): WorkingCopy {
    const workspace = queryWorkspaceById(this.storage.db, id);
    if (!workspace) throw new Error("Working copy not found. Add it from the dashboard.");
    return workspace;
  }

  /** A provider result cannot select another workspace's review namespace. */
  private accept(workspace: string, snapshot: LocalSnapshot): LocalSnapshot {
    if (snapshot.workspace.id !== workspace)
      throw new Error("Snapshot belongs to another workspace.");
    return acceptSnapshot(this.storage.db, snapshot);
  }
}
