import type { DiffContents, GitHubClient } from "../github/githubClient";

/**
 * The old and new files behind a PR or single-commit diff, shared by every reader.
 *
 * Reconciliation and the browser request the same immutable files. This shares both in-flight
 * requests and their results, and bounds the cache for a long-running daemon.
 */
export class FileSources {
  private sources = new Map<string, Promise<DiffContents>>();

  constructor(private github: Pick<GitHubClient, "contents">) {}

  /** Load the exact old/new files behind an immutable PR or single-commit diff. */
  contents(
    repo: string,
    head: string,
    base: string,
    path: string,
    oldPath: string,
    single: boolean,
  ): Promise<DiffContents> {
    const key = JSON.stringify([repo.toLowerCase(), head, base, path, oldPath, single]);
    let source = this.sources.get(key);
    if (!source) {
      source = this.github.contents(repo, head, base, path, oldPath, single);
      this.sources.set(key, source);
      // Past 128 entries, drop the oldest, which is first in the Map's insertion order.
      if (this.sources.size > 128) this.sources.delete(this.sources.keys().next().value!);
      // A failed read leaves the cache, so the next request tries GitHub again.
      void source.catch(() => {
        if (this.sources.get(key) === source) this.sources.delete(key);
      });
    }
    return source;
  }
}
