import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Storage } from "../database/storage";
import type { PullRequestRef } from "../trpc/refs";
import { runCommand } from "../daemon/commands";
import { dataDirectory } from "../daemon/daemonConfig";
import { errorMessage } from "../../shared/errors";
import { prAlias } from "../../shared/reviewAlias";

interface HeadObservation {
  head: string;
  readStarted: number;
}

interface Lease {
  alias: string;
  head: string;
  cwd: string;
  latest: HeadObservation;
  ready: boolean;
  readers: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Keep the current checkout for 24 idle hours. Keep the bare clone for reuse. */
const idleMs = 24 * 60 * 60_000;
/** Biff names each checkout after the PR number and the full head SHA. */
const checkoutName = /^\d+-[0-9a-f]{40}$/;
const cloneStaging = "cloning";

/**
 * Manage detached PR checkouts separately from the user's editable working copies.
 * Use one manager per checkout root. A second manager could delete a live checkout
 * at startup because each manager tracks its own readers.
 */
export class ManagedWorkingCopies {
  private readonly leases = new Map<string, Lease>();
  private stopping = new AbortController();

  constructor(
    private storage: Storage,
    private root = resolve(dataDirectory, "agents"),
    private remote = (repo: string) => `https://github.com/${repo}.git`,
  ) {}

  /**
   * Return the latest known PR head and release other checkouts once their readers finish.
   * Pass the request's start time from `performance.now()` so a slow response
   * can't mark a newer checkout for removal.
   */
  observeHead(alias: string, head: string, readStarted: number): HeadObservation {
    const latest = { head, readStarted };
    for (const lease of this.leases.values()) {
      if (lease.alias !== alias) continue;
      // Every lease for this PR shares the latest observation, so one match settles a late read.
      // A later request can still restore an older head after a force push.
      if (lease.latest.readStarted > readStarted) return lease.latest;
      lease.latest = latest;
      if (lease.head !== head && !lease.readers) void this.release(lease).catch(console.error);
    }
    return latest;
  }

  /**
   * Run `work` in a detached checkout of `head`, shared with other readers of that PR revision.
   * A push cannot change the files under a running agent.
   *
   * When GitHub supplies the head, pass `readStarted` from the start of that request.
   * Otherwise Biff treats the head as current at the time of this call.
   */
  async withWorktree<T>(
    pr: PullRequestRef,
    head: string,
    base: string,
    work: (cwd: string) => Promise<T>,
    options: { signal?: AbortSignal; readStarted?: number } = {},
  ): Promise<T> {
    const signal = options.signal
      ? AbortSignal.any([this.stopping.signal, options.signal])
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
    // A delayed question reads `head` to match its diff. `latest.head` tells us
    // whether to keep that checkout when its last reader finishes.
    const latest = this.observeHead(alias, head, options.readStarted ?? performance.now());

    // A push can arrive while a reader waits for Git. Register the lease before queuing work
    // so Biff can mark the old checkout for removal even before Git creates the directory.
    let lease = this.leases.get(cwd);
    if (!lease) {
      lease = { alias, head, cwd, latest, readers: 0, ready: false };
      this.leases.set(cwd, lease);
    }
    clearTimeout(lease.timer);
    lease.readers++;
    try {
      await this.storage.serialize(folder, () => this.prepare(repo, lease, base, signal));
      signal.throwIfAborted();
      // Run the agent outside the queue so another question can prepare its checkout meanwhile.
      return await work(cwd);
    } finally {
      if (--lease.readers === 0) {
        if (!lease.ready || lease.head !== lease.latest.head || this.stopping.signal.aborted) {
          // Saving the answer must not wait behind unrelated Git operations in the repository queue.
          void this.release(lease).catch(console.error);
        } else {
          lease.timer = setTimeout(() => void this.release(lease).catch(console.error), idleMs);
          lease.timer.unref();
        }
      }
    }
  }

  /** Remove interrupted clones and unclaimed checkouts after a restart. Keep each bare repository. */
  async cleanOrphans(): Promise<void> {
    if (!existsSync(this.root)) return;
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.includes("%2F")) continue;
      const folder = join(this.root, entry.name);
      await this.storage.serialize(folder, async () => {
        for (const name of await readdir(folder)) {
          const path = join(folder, name);
          // A question can claim a checkout before cleanup reaches this repository.
          // Clones use the same queue, so Git can't still be writing to the staging directory.
          const unclaimedCheckout = checkoutName.test(name) && !this.leases.has(path);
          if (name === cloneStaging || unclaimedCheckout)
            await rm(path, { recursive: true, force: true });
        }
      });
    }
  }

  /** Abort expensive fetches on shutdown and discard idle checkouts. */
  async stop(): Promise<void> {
    this.stopping.abort();
    for (const lease of this.leases.values()) {
      if (!lease.readers) await this.release(lease);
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
      const staging = join(folder, cloneStaging);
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

  /** Release an idle checkout so the next reader can request a fresh one. */
  private async release(lease: Lease): Promise<void> {
    const { cwd } = lease;
    clearTimeout(lease.timer);
    // A new reader can claim the same path as soon as we delete the lease.
    // Queue Git's removal before yielding so it runs before that reader recreates the checkout.
    this.leases.delete(cwd);
    // Git may have stopped before it registered the worktree. On the next attempt,
    // prepare clears leftover files and prunes stale Git records.
    if (!lease.ready) return;
    const folder = dirname(cwd);
    await this.storage.serialize(folder, async () => {
      await runCommand(["git", "worktree", "remove", "--force", cwd], {
        cwd: join(folder, "repo.git"),
      });
    });
  }
}
