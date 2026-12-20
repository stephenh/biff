import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { perStorage, type Storage } from "../database/storage";
import type { PullRequestRef } from "../trpc/refs";
import { runCommand } from "../daemon/commands";
import { dataDirectory } from "../daemon/daemonConfig";
import { errorMessage } from "../../shared/errors";
import { prAlias } from "../../shared/reviewAlias";

interface Lease {
  alias: string;
  head: string;
  cwd: string;
  observedAt: number;
  ready: boolean;
  superseded: boolean;
  readers: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Keep the current checkout for 24 idle hours. Keep the bare clone for reuse. */
const idleMs = 24 * 60 * 60_000;
const leasesFor = perStorage(() => new Map<string, Lease>());

/**
 * When Biff sees a push, queue the old checkout for removal without waiting for another question.
 * If readers still need it, queue removal when the last reader finishes.
 */
export function releaseSupersededCheckouts(
  storage: Storage,
  alias: string,
  head: string,
  observedAt = performance.now(),
): void {
  for (const lease of leasesFor(storage).values()) {
    // A slow refresh can return an older head after a question has already used the new one.
    if (lease.alias !== alias || lease.observedAt > observedAt) continue;
    lease.observedAt = observedAt;
    // A force push can restore this head before the last reader finishes. Keep it for reuse then.
    lease.superseded = lease.head !== head;
    if (lease.superseded && !lease.readers) void release(storage, lease).catch(console.error);
  }
}

/** Biff owns these directories. They never join the user's registry of editable working copies. */
export class ManagedWorkingCopies {
  private stopping = new AbortController();

  constructor(
    private storage: Storage,
    private root = resolve(dataDirectory, "agents"),
    private remote = (repo: string) => `https://github.com/${repo}.git`,
  ) {}

  /**
   * Share a detached checkout across readers while serializing Git mutations per repository.
   *
   * The lease includes the head so a push can never change files under a running agent.
   * Release the repository queue before Claude starts reading the checkout.
   */
  async withWorktree<T>(
    pr: PullRequestRef,
    head: string,
    base: string,
    work: (cwd: string) => Promise<T>,
    turnSignal?: AbortSignal,
  ): Promise<T> {
    const signal = turnSignal
      ? AbortSignal.any([this.stopping.signal, turnSignal])
      : this.stopping.signal;
    const repo = pr.repo.toLowerCase();
    if (
      repo.split("/").some((part) => part === "." || part === "..") ||
      !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
      !Number.isSafeInteger(pr.number) ||
      ![head, base].every((sha) => /^[a-f0-9]{40}$/.test(sha))
    )
      throw new Error("Invalid PR comparison.");
    const folder = join(this.root, encodeURIComponent(repo));
    const cwd = join(folder, `${pr.number}-${head}`);
    signal.throwIfAborted();
    const alias = prAlias(repo, pr.number);
    releaseSupersededCheckouts(this.storage, alias, head);

    // A push can arrive while a reader waits for Git. Register the lease before queuing work
    // so Biff can mark the old checkout for removal even before Git creates the directory.
    const leases = leasesFor(this.storage);
    let lease = leases.get(cwd);
    if (!lease) {
      lease = {
        alias,
        head,
        cwd,
        observedAt: performance.now(),
        readers: 0,
        ready: false,
        superseded: false,
      };
      leases.set(cwd, lease);
    }
    clearTimeout(lease.timer);
    lease.readers++;
    try {
      await this.storage.serialize(folder, () => this.prepare(repo, lease, base, signal));
      signal.throwIfAborted();
      return await work(cwd);
    } finally {
      if (--lease.readers === 0) {
        if (!lease.ready || lease.superseded || this.stopping.signal.aborted) {
          // Saving the answer must not wait behind unrelated Git operations in the repository queue.
          void release(this.storage, lease).catch(console.error);
        } else {
          lease.timer = setTimeout(
            () => void release(this.storage, lease).catch(console.error),
            idleMs,
          );
          lease.timer.unref();
        }
      }
    }
  }

  /** Discard only generated checkouts left by a previous daemon. Git prunes their records on reuse. */
  async cleanOrphans(): Promise<void> {
    if (!existsSync(this.root)) return;
    const leases = leasesFor(this.storage);
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.includes("%2F")) continue;
      const folder = join(this.root, entry.name);
      await this.storage.serialize(folder, async () => {
        for (const name of await readdir(folder)) {
          const path = join(folder, name);
          if (name === "cloning" || (/^\d+-[0-9a-f]{40}$/.test(name) && !leases.has(path)))
            await rm(path, { recursive: true, force: true });
        }
      });
    }
  }

  /** Abort expensive fetches on shutdown and discard idle checkouts. */
  async stop(): Promise<void> {
    this.stopping.abort();
    for (const lease of leasesFor(this.storage).values()) {
      if (!lease.readers) await release(this.storage, lease);
    }
  }

  /**
   * Clone full history once and retain the reviewed revision across force pushes.
   *
   * A partial clone after a crash must never appear ready to a later reader.
   */
  private async prepare(repo: string, lease: Lease, base: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const { cwd, head } = lease;
    const folder = dirname(cwd);
    const bare = join(folder, "repo.git");
    const git = [
      "git",
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "-c",
      "core.hooksPath=/dev/null",
    ];
    const options = {
      signal,
      timeoutMs: 15 * 60_000,
      env: {
        // A user's insteadOf rule can switch GitHub HTTPS to SSH, bypassing the gh credential helper.
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_LFS_SKIP_SMUDGE: "1",
      },
    };
    if (!existsSync(bare)) {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const staging = join(folder, "cloning");
      await rm(staging, { recursive: true, force: true });
      await runCommand(
        [...git, "clone", "--bare", "--no-local", "--", this.remote(repo), staging],
        options,
      );
      await rename(staging, bare);
    }
    function run(...args: string[]) {
      return runCommand([...git, ...args], { ...options, cwd: bare });
    }

    /** Fetch by SHA because a push can move the pull ref after this turn chose its comparison. */
    async function pin(kind: "heads" | "bases", sha: string) {
      try {
        await run("cat-file", "-e", `${sha}^{commit}`);
      } catch {
        signal.throwIfAborted();
        await run("fetch", "origin", sha).catch((error) => {
          signal.throwIfAborted();
          throw new Error(
            `Could not fetch PR commit ${sha.slice(0, 7)}. Retry to check the latest revision. ${errorMessage(error)}`,
          );
        });
      }
      await run("update-ref", `refs/biff/${kind}/${sha}`, sha);
    }

    // The base branch can advance while the PR head stays the same.
    // Pin both commits before reuse so Git can compare the head with the new base.
    await pin("heads", head);
    await pin("bases", base);
    if (lease.ready) return;
    // A crash or an interrupted checkout can leave files without a live lease.
    await rm(cwd, { recursive: true, force: true });
    await run("worktree", "prune", "--expire", "now");
    await run("worktree", "add", "--detach", cwd, head);
    lease.ready = true;
  }
}

/** Release an idle checkout so the next reader can request a fresh one. */
async function release(storage: Storage, lease: Lease): Promise<void> {
  const { cwd } = lease;
  clearTimeout(lease.timer);
  // A new reader can claim the same path as soon as we delete the lease.
  // Queue Git's removal before yielding so it runs before that reader recreates the checkout.
  leasesFor(storage).delete(cwd);
  // Git may have stopped before it registered the worktree. On the next attempt,
  // prepare clears leftover files and prunes stale Git records.
  if (!lease.ready) return;
  const folder = dirname(cwd);
  await storage.serialize(folder, async () => {
    await runCommand(["git", "worktree", "remove", "--force", cwd], {
      cwd: join(folder, "repo.git"),
    });
  });
}
