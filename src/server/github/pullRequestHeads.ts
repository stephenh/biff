import type { PullRequestRead } from "../../shared/inbox/inbox";
import { prAlias } from "../../shared/reviewAlias";
import type { GitHubClient } from "./githubClient";

/**
 * Report PR heads from overviews, statuses and lists of PRs.
 * Include each request's start time so the manager can ignore late responses to earlier requests.
 */
export function withHeadObservations(
  client: GitHubClient,
  onHeadObserved: (alias: string, head: string, readStarted: number) => void,
): GitHubClient {
  const reads = {
    async pullRequest(repo, number) {
      const started = performance.now();
      const pr = await client.pullRequest(repo, number);
      onHeadObserved(prAlias(repo, number), pr.head.sha, started);
      return pr;
    },
    async status(repo, number, overview) {
      const started = performance.now();
      const status = await client.status(repo, number);
      // A push can separate the two reads. Ask AI uses the overview, so report the
      // status head only if the caller skipped the overview or the overview failed.
      if (!overview || !(await overview.catch(() => undefined)))
        onHeadObserved(prAlias(repo, number), status.head, started);
      return status;
    },
    async openPullRequests(repo) {
      const started = performance.now();
      const prs = await client.openPullRequests(repo);
      // Some stack entries have branch names but no SHA to compare.
      for (const pr of prs)
        if (pr.head.sha) onHeadObserved(prAlias(repo, pr.number), pr.head.sha, started);
      return prs;
    },
    searchPullRequests: (tab) => readBatch(() => client.searchPullRequests(tab)),
    trackedPullRequests: (aliases) => readBatch(() => client.trackedPullRequests(aliases)),
  } satisfies Partial<GitHubClient>;

  // Keep the proxy as `this` for other methods. Their own calls to `this.pullRequest`
  // must report a push even when it prevents a write or invalidates a diff.
  return new Proxy(client, {
    get(target, key, receiver) {
      return Object.hasOwn(reads, key)
        ? Reflect.get(reads, key)
        : Reflect.get(target, key, receiver);
    },
  });

  /** Report each PR's head from its status as soon as the batch arrives. */
  async function readBatch<T extends PullRequestRead>(request: () => Promise<T[]>) {
    const started = performance.now();
    const reads = await request();
    for (const read of reads)
      onHeadObserved(
        prAlias(read.pr.repository.nameWithOwner, read.pr.number),
        read.status.head,
        started,
      );
    return reads;
  }
}
