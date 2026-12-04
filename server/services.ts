import { AgentSessions } from "./agentSessions";
import type { GitHub } from "./github";
import { GitHubViewedSync } from "./githubViewedSync";
import { Inbox } from "./inbox";
import { LocalPrLinks } from "./localPrLinks";
import { PullRequestReads } from "./pullRequestReads";
import { settleReviewReconciliations } from "./reviewReconciliation";
import type { Storage } from "./storage";
import { SymbolIndexes } from "./symbolIndexes";
import { Workspaces } from "./workspaces";

/** What every procedure can use. `createServices` builds all of it. */
export interface Services {
  storage: Storage;
  github: GitHub;
  workspaces: Workspaces;
  agentSessions: AgentSessions;
  prReads: PullRequestReads;
  symbols: SymbolIndexes;
  inbox: Inbox;
  githubViewedSync: GitHubViewedSync;
  localPrLinks: LocalPrLinks;
}

/** How long shutdown waits for admitted work before it closes the database anyway. */
const drainTimeoutMs = 10_000;

/**
 * Build every service over one database and one GitHub adapter.
 *
 * The daemon and the tests both build services here, so a test cannot leave one out and get
 * different behavior. Nothing starts polling yet: the daemon calls `startServices` for that.
 * `viewer` is the authenticated GitHub login, which the inbox needs to sort PRs into queues.
 */
export function createServices(storage: Storage, github: GitHub, viewer: string): Services {
  const workspaces = new Workspaces(storage);
  return {
    storage,
    github,
    workspaces,
    agentSessions: new AgentSessions(storage),
    prReads: new PullRequestReads(storage, github),
    symbols: new SymbolIndexes(storage),
    inbox: new Inbox(storage, viewer, github),
    githubViewedSync: new GitHubViewedSync(storage, github),
    localPrLinks: new LocalPrLinks(storage, workspaces),
  };
}

/** Start the daemon's background polling: inbox discovery, local PR links, and Viewed sync. */
export function startServices(services: Services): void {
  services.inbox.start();
  services.localPrLinks.start();
  services.githubViewedSync.start();
}

/**
 * Stop polling, let admitted work finish, then close the database.
 *
 * Background work can wait on GitHub for up to a minute. Shutdown stops waiting after ten seconds,
 * so a restart cannot hang on a slow request. `Storage.close` still waits for admitted local writes.
 */
export async function stopServices(services: Services): Promise<void> {
  // A failed refresh has already reported itself; it must not stop the database from closing.
  const drained = Promise.allSettled([
    services.inbox.stop(),
    services.localPrLinks.stop(),
    services.githubViewedSync.stop(),
    services.prReads.drain(),
    settleReviewReconciliations(services.storage),
  ]);
  const timeout = Promise.withResolvers<void>();
  const timer = setTimeout(timeout.resolve, drainTimeoutMs);
  await Promise.race([drained, timeout.promise]);
  clearTimeout(timer);
  await services.storage.close();
}
