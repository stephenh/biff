import { AgentSessions } from "../agentSessions/agentSessions";
import { Publication } from "../discussions/publication";
import { ThreadSync } from "../discussions/threadSync";
import type { GitHubClient } from "../github/githubClient";
import { Inbox } from "../inbox/inbox";
import { FileSources } from "../pullRequests/fileSources";
import { PullRequestReads } from "../pullRequests/pullRequestReads";
import { RepositoryUsers } from "../pullRequests/repositoryUsers";
import { settleReviewReconciliations } from "../reviews/reviewReconciliation";
import type { Storage } from "../database/storage";
import { SymbolIndexes } from "../symbols/symbolIndexes";
import { Workspaces } from "../workspaces/workspaces";
import type { WorkspaceProvider } from "../workspaces/workspaceProvider";

/** What every procedure can use. `createServices` builds all of it. */
export interface Services {
  storage: Storage;
  github: GitHubClient;
  fileSources: FileSources;
  threadSync: ThreadSync;
  publication: Publication;
  repositoryUsers: RepositoryUsers;
  workspaces: Workspaces;
  agentSessions: AgentSessions;
  prReads: PullRequestReads;
  symbols: SymbolIndexes;
  inbox: Inbox;
}

/** How long shutdown waits for admitted work before it closes the database anyway. */
const drainTimeoutMs = 10_000;

/**
 * Build every service over one database and one GitHub adapter.
 *
 * The daemon and the tests both build services here, so a test cannot leave one out and get
 * different behavior. Nothing starts polling yet: the daemon calls `startServices` for that.
 * `viewer` is the authenticated GitHub login, which the inbox needs to sort PRs into queues.
 * `workspaceProvider` replaces jj and Git for working copies; only the browser-test server passes one.
 */
export function createServices(
  storage: Storage,
  github: GitHubClient,
  viewer: string,
  workspaceProvider?: WorkspaceProvider,
): Services {
  const fileSources = new FileSources(github);
  const threadSync = new ThreadSync(storage, github, fileSources);
  return {
    storage,
    github,
    fileSources,
    threadSync,
    publication: new Publication(storage, github),
    repositoryUsers: new RepositoryUsers(github, storage),
    workspaces: new Workspaces(storage, undefined, workspaceProvider),
    agentSessions: new AgentSessions(storage),
    prReads: new PullRequestReads(storage, github, threadSync),
    symbols: new SymbolIndexes(storage),
    inbox: new Inbox(storage, viewer, github, threadSync),
  };
}

/** Start the daemon's background polling: inbox discovery. */
export function startServices(services: Services): void {
  services.inbox.start();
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
    services.prReads.drain(),
    settleReviewReconciliations(services.storage),
  ]);
  const timeout = Promise.withResolvers<void>();
  const timer = setTimeout(timeout.resolve, drainTimeoutMs);
  await Promise.race([drained, timeout.promise]);
  clearTimeout(timer);
  await services.storage.close();
}
