import type { Database } from "bun:sqlite";
import type { InboxTab, PullRequestRead, TrackedPullRequest } from "../../shared/inbox/inbox";
import type {
  PullRequest,
  PullRequestStatus,
  PullRequestSummary,
} from "../../shared/pullRequests/pullRequests";
import { conversationActivity } from "../../shared/discussions/commentActivity";
import { errorMessage } from "../../shared/errors";
import { prAlias } from "../../shared/reviews/reviewAliases";
import { forEachLimited } from "../daemon/commands";
import type { Storage } from "../database/storage";
import { autoReadComments } from "../discussions/commentReads";
import { notifyDiscussion } from "../discussions/discussionThreads";
import { queryGitHubMessageUpdatedAt } from "../stores/reviewMessageStore";
import type { ThreadSync } from "../discussions/threadSync";
import type { GitHubClient, GitHubThread } from "../github/githubClient";
import {
  insertUserStateIfMissing,
  queryPersonal,
  updateUnarchived,
} from "../stores/prUserStateStore";
import { queryInboxQueue, upsertInboxQueue, upsertQueueError } from "../stores/inboxQueueStore";
import { queryTrackedPrsByCheck, upsertTrackedPr } from "../stores/inboxTrackedPrStore";
import { storeQueuePrs } from "../stores/inboxQueuePrStore";
import { saveLifecycle, type Lifecycle } from "../inbox/lifecycle";
import { followLatestReview } from "../inbox/newChanges";
import { clearAbsentPrFollowUps, reconcileFollowUpThreads } from "../progress/followUps";
import { beginHunkGeneration } from "../progress/hunkGenerations";
import { needsFollowUpDiff, parsePatchHunks } from "../progress/logicalHunks";
import { findOrCreateReview } from "../reviews/reviews";
import { queryReviewByAlias } from "../stores/reviewStore";
import { importConversation, importResolutions } from "./conversationImport";
import {
  queryHasPullRequest,
  queryOpenPullRequests,
  queryPullRequestRow,
  queryViewerRequestedAt,
  updateConversationImport,
  updateConversationRefreshedAt,
  updateConversationStale,
  updateRefreshError,
  updateRefreshSuccess,
  updateStatus,
} from "../stores/prStore";
import { storeOverview, storeSummary } from "./prs";

/** How old a PR's saved data may get while the PR is on screen. */
const pageInterval = 60_000;
/** How old a tab's saved list must be before Biff refreshes it, and how often the timer checks. */
const tabInterval = 120_000;
/** How long to wait before listing a repository's open PRs again. */
const listInterval = 120_000;
/**
 * How long to wait after a failed refresh of a PR or a tab before the next automatic one.
 *
 * The browser polls every 3 seconds. Without this wait, each poll during a GitHub outage would try again.
 */
const failureCooldown = 120_000;
const day = 86_400_000;

/**
 * What GitHub said about a PR just before its details sync.
 *
 * Every field is missing when a page refresh couldn't read the overview. When an inbox read has no overview,
 * only `overview` is missing.
 */
interface SeenPullRequest {
  updatedAt?: string;
  head?: string;
  overview?: PullRequest;
}

/**
 * Decides when to refresh PRs from GitHub, and saves them in SQLite for every feature that shows them.
 *
 * The inbox and the PR page read the saved PRs. Each read also calls `refreshStaleTabs` or `refreshIfStale`,
 * which refreshes old data in the background. A timer refreshes the inbox too, even with no browser open.
 */
export class PullRequestSync {
  /**
   * Running work, by key:
   * - a page refresh, by the PR's alias
   * - an inbox sync of one PR, by `details:<alias>`
   * - a tab's refresh, by `tabKey`
   * - a refresh of a repository's open PRs, by `listKey`
   */
  private pending = new Map<string, Promise<void>>();
  /**
   * The last failure of each tab, each open-PR list and each unsaved PR, by the same keys. A saved PR's
   * row holds its own.
   */
  private failures = new Map<string, { error: string; at: number }>();
  /** When Biff last started to list each repository's open PRs, by `listKey`. */
  private listedAt = new Map<string, number>();
  /** Aliases of PRs whose next refresh downloads the whole conversation; see `refresh`. */
  private forced = new Set<string>();
  /** Tabs whose running refresh also reads manually archived PRs. */
  private includingArchives = new Set<InboxTab>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private storage: Storage,
    private viewer: string,
    private github: Pick<
      GitHubClient,
      | "overviewAndStatus"
      | "conversation"
      | "reviewThreads"
      | "verifiedPrDiff"
      | "openPullRequests"
      | "trackedPullRequests"
      | "searchPullRequests"
    >,
    private threadSync: Pick<ThreadSync, "refresh">,
    private now: () => number = Date.now,
  ) {}

  /** Refresh the inbox tabs that are due, now and on a two-minute timer, even with no browser open. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.refreshStaleTabs(), tabInterval);
    this.timer.unref();
    this.refreshStaleTabs();
  }

  /** Stop the timer, then wait for the refreshes that already started. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.drain();
  }

  /**
   * Refresh each inbox tab whose saved list is missing or at least two minutes old, in the background.
   *
   * After a tab's refresh fails, this leaves the tab alone for two minutes.
   */
  refreshStaleTabs(): void {
    for (const tab of ["authored", "requested"] as const) {
      const savedAt = queryInboxQueue(this.storage.db, tab)?.updated_at_ms;
      if (this.isDue(savedAt, tabInterval, this.tabState(tab).failure)) void this.refreshTab(tab);
    }
  }

  /**
   * Refresh one inbox tab from GitHub: its list of PRs, then each PR's comments, threads and follow-ups.
   *
   * A call while the tab refreshes joins that refresh. It never rejects; on failure, it saves the tab's
   * error.
   *
   * By default it skips finished PRs that aren't due (see `isFinishedPrDue`), and manually archived PRs that
   * are missing from GitHub's search results. `includeArchived` reads both. If the running refresh skips
   * them, this runs again after it.
   */
  refreshTab(tab: InboxTab, includeArchived = false): Promise<void> {
    const key = tabKey(tab);
    const running = this.pending.get(key);
    if (running && includeArchived && !this.includingArchives.has(tab))
      return running.then(() => this.refreshTab(tab, true));
    if (includeArchived) this.includingArchives.add(tab);
    return this.run(
      key,
      () => this.fetchTab(tab, includeArchived).finally(() => this.includingArchives.delete(tab)),
      (error) => {
        this.saveFailure(key, error);
        upsertQueueError(this.storage.db, tab, error);
      },
    );
  }

  /** Whether a refresh of the inbox tab is running, and its last failure. */
  tabState(tab: InboxTab): SyncState {
    return this.state(tabKey(tab));
  }

  /**
   * When the reader opens a PR by URL, keep it in the inbox and sync it.
   *
   * It rejects when GitHub has no such PR.
   */
  async track(repo: string, number: number): Promise<void> {
    const [read] = await this.github.trackedPullRequests([prAlias(repo, number)]);
    if (!read) throw new Error("PR not found");
    this.storage.db.transaction(() => this.saveInboxRead(read))();
    await this.syncDetails(read);
  }

  /**
   * Refresh the PR on screen in the background, when its saved data is missing or at least a minute old.
   *
   * `savedAt` is when Biff saved the page's data, in epoch ms. It's missing when Biff has no data, or saved
   * it as another account. After a sync of the PR fails, this waits two minutes before it refreshes the PR
   * again.
   */
  refreshIfStale(repo: string, number: number, savedAt: number | null | undefined): void {
    if (this.isDue(savedAt, pageInterval, this.refreshState(repo, number).failure))
      void this.refresh(repo, number);
  }

  /**
   * Refresh one PR from GitHub in the background. A call while one runs joins it.
   *
   * It also refreshes the repository's open PRs, for the PR's stack, unless Biff did so in the last
   * two minutes. The returned promise doesn't wait for that.
   *
   * With `force`, it downloads the whole conversation even when GitHub's `updatedAt` hasn't moved. I.e.
   * after the reader posts a reply, the browser forces a refresh to show GitHub's copy of it.
   *
   * On failure, it saves the PR's refresh error, which the next read reports.
   */
  refresh(repo: string, number: number, force = false): Promise<void> {
    const alias = prAlias(repo, number);
    if (force) this.forced.add(alias);
    // The list is large, and the PRs in a stack share it, so read it at most once per interval.
    if (this.now() - (this.listedAt.get(listKey(repo)) ?? 0) >= listInterval)
      this.refreshOpenPullRequests(repo);
    return this.run(
      alias,
      async () => {
        // A running refresh may have downloaded the conversation before the reader's reply reached
        // GitHub. So when a call forces a refresh meanwhile, refresh once more.
        do await this.oneAtATime(alias, () => this.fetch(repo, number));
        while (this.forced.has(alias));
      },
      (error) => this.savePrFailure(alias, error),
    );
  }

  /**
   * Sync the comments, threads and follow-ups of a PR whose status the inbox just saved.
   *
   * It never rejects; on failure, it saves the PR's refresh error.
   */
  private syncDetails(read: PullRequestRead): Promise<void> {
    const repo = read.pr.repository.nameWithOwner;
    const alias = prAlias(repo, read.pr.number);
    return this.run(
      `details:${alias}`,
      () =>
        this.oneAtATime(alias, () =>
          this.fetchDetails(
            repo,
            read.pr.number,
            {
              updatedAt: read.pr.updatedAt,
              head: read.status.head,
              overview: read.overview,
            },
            false,
          ),
        ),
      (error) => this.savePrFailure(alias, error),
    );
  }

  /** Refresh the repository's open PRs in the background, unless a refresh is already running. */
  refreshOpenPullRequests(repo: string): void {
    const key = listKey(repo);
    void this.run(
      key,
      () => {
        this.listedAt.set(key, this.now());
        return this.fetchOpenPullRequests(repo);
      },
      (error) => this.saveFailure(key, error),
    );
  }

  /** Whether a page refresh of the PR is running, and the last failure of any sync of it. */
  refreshState(repo: string, number: number): SyncState {
    const alias = prAlias(repo, number);
    const state = this.state(alias);
    const row = queryPullRequestRow(this.storage.db, alias);
    if (!row) return state;
    const failure = row.refresh_error
      ? { error: row.refresh_error, at: row.refresh_attempted_at_ms ?? 0 }
      : undefined;
    return { ...state, failure };
  }

  /** Whether a refresh of the repository's open PRs is running, and its last failure. */
  openPullRequestsState(repo: string): SyncState {
    return this.state(listKey(repo));
  }

  /**
   * Save a PR's new status from GitHub, its lifecycle, and which of the reader's reviews to follow.
   *
   * `lifecycle` is undefined when GitHub's answer has no state; the saved state then stays. Call this in a
   * transaction, after saving the PR's summary.
   */
  private saveStatus(alias: string, status: PullRequestStatus, lifecycle?: Lifecycle): void {
    const db = this.storage.db;
    // Save the state before `updateStatus` replaces the review request that Shipped reads.
    if (lifecycle) saveLifecycle(this.storage, this.viewer, alias, lifecycle, this.now());
    updateStatus(db, alias, status, this.viewer, this.now());
    // `followLatestReview` skips a PR without a `pr_user_state` row, so create the row first.
    insertUserStateIfMissing(db, alias);
    followLatestReview(db, alias, this.viewer);
  }

  /** Wait for the refreshes that already started, before tests or shutdown close the database. */
  async drain(): Promise<void> {
    await Promise.all(this.pending.values());
  }

  /**
   * Refresh a PR's overview and status, then its details.
   *
   * When the overview or the status fails, it still saves the other one and syncs the details. Then it
   * throws the error, so `refresh` records it.
   */
  private async fetch(repo: string, number: number): Promise<void> {
    const alias = prAlias(repo, number);
    const db = this.storage.db;
    // This refresh answers every forced call so far. The saved conversation stays stale until it succeeds.
    if (this.forced.delete(alias)) updateConversationStale(db, alias);
    const pair = this.github.overviewAndStatus(repo, number);
    const [overview, status] = await Promise.allSettled([pair.overview, pair.status]);
    const saved = await this.storage.serialize("review", async () =>
      db.transaction(() => {
        if (overview.status === "fulfilled") storeOverview(db, repo, overview.value, this.now());
        // The overview first saves a PR. A mistyped URL has no overview, so there is nothing to update.
        if (!queryHasPullRequest(db, alias)) return false;
        if (status.status === "fulfilled")
          this.saveStatus(
            alias,
            status.value,
            status.value.state ? { state: status.value.state } : undefined,
          );
        return true;
      })(),
    );
    if (saved) {
      const pr = overview.status === "fulfilled" ? overview.value : undefined;
      const seen = { updatedAt: pr?.updated_at, head: pr?.head.sha, overview: pr };
      await this.fetchDetails(repo, number, seen, true);
    }
    for (const result of [overview, status]) if (result.status === "rejected") throw result.reason;
  }

  /**
   * Bring a PR's comments, threads and follow-ups up to date with what GitHub just said about it.
   *
   * Pass `onScreen` for the PR page, to also import line comment changes that don't move `updatedAt`.
   */
  private async fetchDetails(
    repo: string,
    number: number,
    seen: SeenPullRequest,
    onScreen: boolean,
  ): Promise<void> {
    const alias = prAlias(repo, number);
    const db = this.storage.db;
    const row = queryPullRequestRow(db, alias)!;

    // `updatedAt` says only that something on the PR changed, not that the reader has unread comments.
    // The saved time can be newer than `seen`, when another sync imported the conversation while this one
    // waited. Download the conversation again when:
    // - The overview failed, so `seen` has no time to compare.
    // - Biff saved the conversation as another account, whose thread permissions differ.
    // - The last sync failed, perhaps after it saved the conversation but before it finished with it.
    const current =
      seen.updatedAt !== undefined &&
      (row.conversation_pr_updated_at ?? "") >= seen.updatedAt &&
      row.conversation_viewer?.toLowerCase() === this.viewer.toLowerCase() &&
      !row.refresh_error;
    // The inbox skips `importLineCommentChanges`, because it would add a request for every open PR.
    const [conversation] = await Promise.allSettled([
      !current
        ? this.importConversation(repo, number, seen.updatedAt)
        : onScreen
          ? this.importLineCommentChanges(repo, number, seen.updatedAt)
          : undefined,
    ]);

    // A failed conversation download must not keep the threads on an old head. `head` is missing when the
    // overview failed; moving threads needs it, so the next refresh moves them.
    if (seen.head) await this.followHead(repo, number, seen.head, seen.overview);
    if (conversation.status === "rejected") throw conversation.reason;
    updateRefreshSuccess(db, alias, this.now());
  }

  /**
   * Import the PR's whole conversation, and remember GitHub's `updatedAt` only if it imported every row.
   *
   * `updatedAt` was read before the comment pages, so a comment posted meanwhile moves GitHub's value
   * past it, and the next refresh imports again.
   */
  private async importConversation(
    repo: string,
    number: number,
    updatedAt: string | undefined,
  ): Promise<void> {
    const alias = prAlias(repo, number);
    const db = this.storage.db;
    // The import compares this with `biff_changed_at_ms`, which Biff's writes stamp with `Date.now()`. So
    // use the same clock, not the sync's `now`, which tests replace.
    const startedAt = Date.now();
    const conversation = await this.github.conversation(repo, number);
    // The import saves threads under the PR's review, inside a transaction that can't wait for
    // `findOrCreateReview`. So create the review first when the conversation has any activity.
    const events = conversationActivity(conversation);
    if (events.length) await findOrCreateReview(this.storage, alias);
    // Mark review bots' comments read before the import, so unread counts never include them.
    await autoReadComments(this.storage, alias, events);
    await this.storage.serialize("review", async () =>
      db.transaction(() => {
        const complete = importConversation(db, alias, conversation, startedAt);
        updateConversationImport(db, alias, complete ? (updatedAt ?? null) : null, this.viewer);
        updateConversationRefreshedAt(db, alias, this.now());
        followLatestReview(db, alias, this.viewer);
      })(),
    );
    // The import may have linked local messages to their GitHub comments, so update open discussions.
    notifyDiscussion(this.storage);
    // Look the review up after the GitHub request above, in case a merge moved the PR to another review.
    const review = queryReviewByAlias(db, alias);
    if (review)
      await reconcileFollowUpThreads(
        this.storage,
        review.id,
        conversation.inline.map((comment) => comment.id),
        startedAt,
      );
  }

  /**
   * Import edited line comments and resolved threads that didn't move the PR's `updatedAt`.
   *
   * On GitHub, editing a line comment or resolving a thread doesn't move it. Posting or deleting a line
   * comment does, about 10 seconds later.
   */
  private async importLineCommentChanges(
    repo: string,
    number: number,
    updatedAt: string | undefined,
  ): Promise<void> {
    const alias = prAlias(repo, number);
    const db = this.storage.db;
    // Uses the same clock as `biff_changed_at_ms`; see `importConversation`.
    const startedAt = Date.now();
    const threads = await this.github.reviewThreads(repo, number);
    // `reviewThreads` says when someone edited each comment, but not the new text. So an edit needs the
    // whole conversation.
    if (hasNewEdit(db, alias, threads)) return this.importConversation(repo, number, updatedAt);
    const changed = await this.storage.serialize("review", async () =>
      db.transaction(() => {
        updateConversationRefreshedAt(db, alias, this.now());
        return importResolutions(db, alias, threads, startedAt);
      })(),
    );
    if (changed) notifyDiscussion(this.storage);
  }

  /** Move the PR's threads to its current head, and clear follow-up flags on hunks missing from its diff. */
  private async followHead(
    repo: string,
    number: number,
    head: string,
    overview: PullRequest | undefined,
  ): Promise<void> {
    const alias = prAlias(repo, number);
    const db = this.storage.db;
    await this.threadSync.refresh(repo, number, undefined, overview);

    // A PR without a review in Biff has no follow-ups to refresh.
    const review = queryReviewByAlias(db, alias);
    if (review && needsFollowUpDiff(this.storage, review.id, head)) {
      // The reconciliation token rejects this write if a merge moves the PR to another review meanwhile.
      const token = beginHunkGeneration(this.storage, review.id, "pr");
      const diff = await this.github.verifiedPrDiff(repo, number, head);
      // This needs only the hunks that the diff still has, so don't classify which ones just change
      // import statements. Don't record this comparison either, or the next classified one would miss
      // new changes.
      const hunks = await parsePatchHunks(diff.patch, head);
      await clearAbsentPrFollowUps(this.storage, review.id, hunks, token);
    }
  }

  /**
   * Refresh one tab: find its PRs, save the tab's list, then sync each PR's details.
   *
   * It saves the list before the details, so a first load can show PRs while their comments still load.
   */
  private async fetchTab(tab: InboxTab, includeArchived: boolean): Promise<void> {
    const db = this.storage.db;
    const found = await this.github.searchPullRequests(tab);
    const foundIds = new Set(found.map(readAlias));

    // The search finds only open PRs, and at most 100. So also read the tab's other PRs, whose state or
    // comments may have changed since. Skip PRs that the reader archived. Still read PRs that Biff archived,
    // because a new reply brings them back. `others` is sorted by last check, oldest first.
    const others = queryTrackedPrsByCheck(db, tab).filter(
      (pr) =>
        !foundIds.has(pr.id) && (includeArchived || queryPersonal(db, pr.id).archivedAt === null),
    );
    const open = others.filter((pr) => pr.state === "OPEN");
    // A tab can have hundreds of finished PRs. Read at most 25 of those per refresh, and leave the rest for
    // the next ones. I.e. with 60 due, three refreshes read 25, 25 and 10. `includeArchived` has no such
    // limit: the reader asked for the whole archive.
    const now = this.now();
    const due = others.filter(
      (pr) => pr.state !== "OPEN" && isFinishedPrDue(pr, now, includeArchived),
    );
    const ids = [...open, ...(includeArchived ? due : due.slice(0, 25))].map((pr) => pr.id);
    const known = ids.length ? await this.github.trackedPullRequests(ids) : [];

    const reads = [...found, ...known];
    db.transaction(() => {
      for (const read of found) this.saveInboxRead({ ...read, state: "OPEN", tab });
      for (const read of known) this.saveInboxRead({ ...read, tab });
      const queueId = upsertInboxQueue(db, tab, this.now());
      storeQueuePrs(db, queueId, foundIds);
    })();

    // Sync at most three PRs at once, because each one can start several `gh` processes. `syncDetails` saves
    // its own failure, so one PR can't stop the others.
    await forEachLimited(reads, 3, (read) => this.syncDetails(read));
  }

  /**
   * Save what the inbox's query returned about a PR: its summary, overview, state and status.
   */
  private saveInboxRead(read: TrackedPullRequest): void {
    const db = this.storage.db;
    const alias = readAlias(read);
    storeSummary(db, read.pr);
    if (read.overview)
      storeOverview(db, read.pr.repository.nameWithOwner, read.overview, this.now());
    this.saveStatus(alias, read.status, read);
    upsertTrackedPr(db, alias, read.tab, this.now());
    // A review request newer than a manual archive unarchives the PR, and ends any snooze. Replies and pushes
    // don't. `queryViewerRequestedAt` returns only requests newer than the archive. I.e. after an archive at
    // 10:00, a request at 10:05 unarchives the PR.
    if (read.state === "OPEN" && queryViewerRequestedAt(db, alias, this.viewer) !== undefined)
      updateUnarchived(db, alias);
  }

  /**
   * Save the repository's open PRs, and the new state of each saved PR that has since closed or merged.
   *
   * The inbox's searches miss some stacked PRs, such as a teammate's draft.
   */
  private async fetchOpenPullRequests(repo: string): Promise<void> {
    const db = this.storage.db;
    const startedAt = this.now();
    const open = await this.github.openPullRequests(repo);

    // Biff saved these PRs as open, but GitHub's list no longer has them. Read each one to learn
    // whether it merged or closed. `trackedPullRequests` fails the whole batch when GitHub can't show
    // one PR, such as a deleted one, so request them separately.
    const listed = new Set(open.map((pr) => pr.number));
    const finished: TrackedPullRequest[] = [];
    await forEachLimited(
      queryOpenPullRequests(db, repo).filter((pr) => !listed.has(pr.number)),
      3,
      async (pr) => {
        const alias = prAlias(repo, pr.number);
        try {
          finished.push(...(await this.github.trackedPullRequests([alias])));
        } catch (error) {
          console.warn(`Could not read ${alias}, which is no longer open:`, error);
        }
      },
    );

    // Save the open and finished PRs in one transaction. When a PR merges, GitHub can retarget its
    // child to `main`. A read between two transactions would show the merged PR as open and unstacked.
    await this.storage.serialize("review", async () =>
      db.transaction(() => {
        for (const pr of open) {
          const alias = prAlias(repo, pr.number);
          // Another refresh may have saved this PR since the list was requested. Keep the newer copy.
          if ((queryPullRequestRow(db, alias)?.overview_refreshed_at_ms ?? 0) > startedAt) continue;
          storeOverview(db, repo, pr, this.now());
          saveLifecycle(this.storage, this.viewer, alias, { state: "OPEN" }, this.now());
        }
        for (const read of finished)
          saveLifecycle(this.storage, this.viewer, prAlias(repo, read.pr.number), read, this.now());
      })(),
    );
  }

  /**
   * Run `work` under `key` in the background, or join it when it's already running.
   *
   * The returned promise never rejects; `failed` gets the error message.
   */
  private run(
    key: string,
    work: () => Promise<void>,
    failed: (error: string) => void,
  ): Promise<void> {
    const existing = this.pending.get(key);
    if (existing) return existing;
    const task = work()
      .then(() => void this.failures.delete(key))
      .catch((cause) => failed(errorMessage(cause)))
      .finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }

  /**
   * Run `work` after any other sync of the same PR, so it sees what that sync saved.
   *
   * I.e. when the inbox and the PR page both notice a new comment, the second one finds the
   * conversation already saved, and doesn't download it again.
   */
  private oneAtATime(alias: string, work: () => Promise<void>): Promise<void> {
    return this.storage.serialize(`github-read:${alias}`, work);
  }

  /**
   * Whether to refresh data that is missing or at least `interval` old.
   *
   * It waits `failureCooldown` after a failure.
   */
  private isDue(
    savedAt: number | null | undefined,
    interval: number,
    failure: SyncState["failure"],
  ): boolean {
    const coolingDown = failure !== undefined && this.now() - failure.at < failureCooldown;
    return !coolingDown && this.now() - (savedAt ?? 0) >= interval;
  }

  /** The state of the work under `key` in `pending` and `failures`. */
  private state(key: string): SyncState {
    return { refreshing: this.pending.has(key), failure: this.failures.get(key) };
  }

  /** Save a PR's failed sync, in memory when Biff never saved the PR, such as from a mistyped URL. */
  private savePrFailure(alias: string, error: string): void {
    if (queryHasPullRequest(this.storage.db, alias))
      updateRefreshError(this.storage.db, alias, error, this.now());
    else this.saveFailure(alias, error);
  }

  /** Remember a failed refresh in memory, for at most 128 PRs, tabs and repositories. */
  private saveFailure(key: string, error: string): void {
    this.failures.set(key, { error, at: this.now() });
    if (this.failures.size > 128) this.failures.delete(this.failures.keys().next().value!);
  }
}

/** Whether work is running, and its last failure, which a later success clears. `at` is in epoch ms. */
export interface SyncState {
  refreshing: boolean;
  failure?: { error: string; at: number };
}

/**
 * Whether the inbox should read a merged or closed PR again, to notice late comments.
 *
 * Late comments get rarer as a PR ages, so the wait between reads grows. It is 1/24 of the time since the
 * PR closed, and at least 30 minutes. I.e. one day after a merge, Biff reads the PR every hour. Two weeks
 * after, it reads the PR every 14 hours. `skipWait` reads it now.
 *
 * After 90 days the inbox stops reading the PR, even with `skipWait`. Biff then notices a late comment only
 * when the reader opens the PR.
 */
function isFinishedPrDue(
  pr: { closed_at_ms: number | null; checked_at_ms: number | null },
  now: number,
  skipWait: boolean,
): boolean {
  // `saveLifecycle` gives every finished PR a closing time.
  const age = now - pr.closed_at_ms!;
  if (age > 90 * day) return false;
  return skipWait || now - (pr.checked_at_ms ?? 0) >= Math.max(30 * 60_000, age / 24);
}

/** The alias of the PR in one of the inbox's GitHub reads. */
function readAlias(read: { pr: PullRequestSummary }): string {
  return prAlias(read.pr.repository.nameWithOwner, read.pr.number);
}

/** The key of an inbox tab's refresh in `pending` and `failures`. */
function tabKey(tab: InboxTab): string {
  return `tab:${tab}`;
}

/** The key of a repository's open-PR refresh in `pending` and `failures`. */
function listKey(repo: string): string {
  return `list:${repo.toLowerCase()}`;
}

/**
 * Whether someone edited one of the threads' comments since Biff imported it.
 *
 * It ignores a comment Biff hasn't imported, such as one in the reader's unsubmitted GitHub review.
 */
function hasNewEdit(db: Database, alias: string, threads: GitHubThread[]): boolean {
  return threads
    .flatMap((thread) => thread.comments.nodes)
    .some((comment) => {
      if (!comment.lastEditedAt) return false;
      const saved = queryGitHubMessageUpdatedAt(db, alias, "inline_comment", comment.databaseId);
      // `null` means that an older version of Biff saved the comment without its time.
      return saved === null || (saved !== undefined && saved < comment.lastEditedAt);
    });
}
