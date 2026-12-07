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
import { WorkingCopies } from "../workingCopies/workingCopies";
import type { WorkingCopyProvider } from "../workingCopies/workingCopyProvider";

/** What every procedure can use. `createServices` builds all of it. */
export interface Services {
  storage: Storage;
  /** The authenticated GitHub login, read once at startup; see `createServices`. */
  viewer: string;
  github: GitHubClient;
  fileSources: FileSources;
  threadSync: ThreadSync;
  publication: Publication;
  repositoryUsers: RepositoryUsers;
  workingCopies: WorkingCopies;
  agentSessions: AgentSessions;
  prReads: PullRequestReads;
  symbols: SymbolIndexes;
  inbox: Inbox;
  /** Aborts when the daemon stops, which closes live streams and answers long polls. */
  stopping: AbortController;
}

/** How long shutdown waits for work already started before it closes the database anyway. */
const drainTimeoutMs = 10_000;

/**
 * Build every service over one database and one GitHub adapter.
 *
 * The daemon and the tests both build services here, so a test cannot leave one out and get
 * different behavior. Nothing starts polling yet: the daemon calls `startServices` for that.
 * `viewer` is the authenticated GitHub login, which the inbox needs to sort PRs into queues.
 * `workingCopyProvider` replaces jj and Git for working copies; only the browser-test server passes one.
 */
export function createServices(
  storage: Storage,
  github: GitHubClient,
  viewer: string,
  workingCopyProvider?: WorkingCopyProvider,
): Services {
  const fileSources = new FileSources(github);
  const threadSync = new ThreadSync(storage, viewer, github, fileSources);
  return {
    storage,
    viewer,
    github,
    fileSources,
    threadSync,
    publication: new Publication(storage, github),
    repositoryUsers: new RepositoryUsers(github, storage),
    workingCopies: new WorkingCopies(storage, undefined, workingCopyProvider),
    agentSessions: new AgentSessions(storage),
    prReads: new PullRequestReads(storage, viewer, github, threadSync),
    symbols: new SymbolIndexes(storage),
    inbox: new Inbox(storage, viewer, github, threadSync),
    stopping: new AbortController(),
  };
}

/** Start the daemon's background polling: inbox discovery. */
export function startServices(services: Services): void {
  services.inbox.start();
}

/**
 * Close live streams, stop polling, let work already started finish, then close the database.
 *
 * `responses` is the HTTP server's stop, which settles once its open responses finish. Closing
 * live streams and answering long polls first lets it settle. Background work can wait on GitHub
 * for up to a minute. Shutdown stops waiting after ten seconds, so a restart cannot hang on a
 * slow request. `Storage.close` still waits for the SQLite writes already queued.
 */
export async function stopServices(
  services: Services,
  responses: Promise<unknown> = Promise.resolve(),
): Promise<void> {
  services.stopping.abort();
  // A failed refresh has already reported itself; it must not stop the database from closing.
  const drained = Promise.allSettled([
    responses,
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
