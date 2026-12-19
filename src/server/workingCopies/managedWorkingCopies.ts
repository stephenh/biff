import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Storage } from "../database/storage";
import type { PullRequestRef } from "../trpc/refs";
import { runCommand } from "../daemon/commands";
import { dataDirectory } from "../daemon/daemonConfig";
import { errorMessage } from "../../shared/errors";

interface Lease {
  readers: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Keep a checkout warm between questions on the same PR. The bare clone survives eviction. */
const idleMs = 15 * 60_000;

/** Biff owns these directories. They never join the user's registry of editable working copies. */
export class ManagedWorkingCopies {
  private leases = new Map<string, Lease>();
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
    const lease = await this.storage.serialize(folder, async () => {
      signal.throwIfAborted();
      let current = this.leases.get(cwd);
      // The base branch can advance while the same PR head is still checked out.
      await this.prepare(repo, head, base, folder, cwd, signal);
      if (!current) {
        current = { readers: 0 };
        this.leases.set(cwd, current);
      }
      clearTimeout(current.timer);
      current.readers++;
      return current;
    });
    try {
      signal.throwIfAborted();
      return await work(cwd);
    } finally {
      if (--lease.readers === 0) {
        if (this.stopping.signal.aborted) await this.release(folder, cwd);
        else {
          lease.timer = setTimeout(
            () => void this.release(folder, cwd).catch(console.error),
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
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.includes("%2F")) continue;
      const folder = join(this.root, entry.name);
      await this.storage.serialize(folder, async () => {
        for (const name of await readdir(folder)) {
          const path = join(folder, name);
          if (name === "cloning" || (/^\d+-[0-9a-f]{40}$/.test(name) && !this.leases.has(path)))
            await rm(path, { recursive: true, force: true });
        }
      });
    }
  }

  /** Abort expensive fetches on shutdown and discard idle checkouts. */
  async stop(): Promise<void> {
    this.stopping.abort();
    for (const [cwd, lease] of this.leases) {
      clearTimeout(lease.timer);
      await this.release(dirname(cwd), cwd);
    }
  }

  private release(folder: string, cwd: string): Promise<void> {
    return this.storage.serialize(folder, async () => {
      const lease = this.leases.get(cwd);
      // A question may have reclaimed this directory while the cleanup waited in the queue.
      if (!lease || lease.readers) return;
      this.leases.delete(cwd);
      await runCommand(["git", "worktree", "remove", "--force", cwd], {
        cwd: join(folder, "repo.git"),
      });
    });
  }

  /**
   * Clone full history once and retain the reviewed revision across force pushes.
   *
   * A partial clone after a crash must never appear ready to a later reader.
   */
  private async prepare(
    repo: string,
    head: string,
    base: string,
    folder: string,
    cwd: string,
    signal: AbortSignal,
  ) {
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

    await pin("heads", head);
    await pin("bases", base);
    if (this.leases.has(cwd)) return;
    // A crash or an interrupted checkout can leave files without a live lease.
    await rm(cwd, { recursive: true, force: true });
    await run("worktree", "prune", "--expire", "now");
    await run("worktree", "add", "--detach", cwd, head);
  }
}
