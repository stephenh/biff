import { AgentSessions } from "../agentSessions/agentSessions";
import { AgentRuns, type ExecuteTurn } from "../agentSessions/agentRuns";
import { updateInterruptedRuns } from "../agentSessions/agentRunStore";
import { Publication } from "../discussions/publication";
import { ThreadSync } from "../discussions/threadSync";
import type { GitHubClient } from "../github/githubClient";
import { withHeadObservations } from "../github/pullRequestHeads";
import { Inbox } from "../inbox/inbox";
import { answerQuestion } from "../insights/insights";
import { ManagedWorkingCopies } from "../workingCopies/managedWorkingCopies";
import { FileSources } from "../pullRequests/fileSources";
import { PullRequestReads } from "../pullRequests/pullRequestReads";
import { PullRequestSync } from "../pullRequests/pullRequestSync";
import { RepositoryUsers } from "../pullRequests/repositoryUsers";
import { settleReviewReconciliations } from "../reviews/reconciliationJobs";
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
  agentRuns: AgentRuns;
  managedWorkingCopies: ManagedWorkingCopies;
  prSync: PullRequestSync;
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
 * Tests can replace local working copies, run AI turns offline or keep PR checkouts in a temporary directory.
 */
export function createServices(
  storage: Storage,
  client: GitHubClient,
  viewer: string,
  options: {
    workingCopyProvider?: WorkingCopyProvider;
    executeTurn?: ExecuteTurn;
    managedWorkingCopies?: ManagedWorkingCopies;
  } = {},
): Services {
  const managedWorkingCopies = options.managedWorkingCopies ?? new ManagedWorkingCopies(storage);
  const github = withHeadObservations(client, (alias, head, started) =>
    managedWorkingCopies.observeHead(alias, head, started),
  );
  const fileSources = new FileSources(github);
  const workingCopies = new WorkingCopies(storage, undefined, options.workingCopyProvider);
  const threadSync = new ThreadSync(storage, viewer, github, fileSources);
  const prSync = new PullRequestSync(storage, viewer, github, threadSync);
  const questionServices = { storage, github, threadSync, managedWorkingCopies };
  return {
    ...questionServices,
    viewer,
    fileSources,
    publication: new Publication(storage, github),
    repositoryUsers: new RepositoryUsers(github, storage),
    workingCopies,
    agentSessions: new AgentSessions(storage),
    agentRuns: new AgentRuns(
      { storage, threadSync, fileSources, workingCopies },
      options.executeTurn ?? ((turn) => answerQuestion(turn, questionServices)),
    ),
    prSync,
    prReads: new PullRequestReads(storage, viewer, prSync),
    symbols: new SymbolIndexes(storage),
    inbox: new Inbox(storage, viewer, github, prSync),
    stopping: new AbortController(),
  };
}

/** Mark unfinished turns as interrupted and start refreshing the inbox once the daemon is listening. */
export function startServices(services: Services): void {
  updateInterruptedRuns(services.storage.db);
  void services.managedWorkingCopies.cleanOrphans().catch(console.error);
  services.prSync.start();
}

/**
 * Close streams, stop polling, cancel active AI turns and drain other work before closing the database.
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
    services.inbox.drain(),
    services.agentRuns.stop(),
    services.managedWorkingCopies.stop(),
    services.prSync.stop(),
    settleReviewReconciliations(services.storage),
  ]);
  const timeout = Promise.withResolvers<void>();
  const timer = setTimeout(timeout.resolve, drainTimeoutMs);
  await Promise.race([drained, timeout.promise]);
  clearTimeout(timer);
  await services.storage.close();
}
