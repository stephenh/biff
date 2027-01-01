import { prFollowUpCount } from "../progress/followUps";
import type { Database } from "bun:sqlite";
import type { Storage } from "../database/storage";
import type { GitHubClient } from "../github/githubClient";
import type {
  InboxAction,
  InboxPR,
  InboxList,
  PersonalState,
  InboxTab,
  TrackedPullRequest,
} from "../../shared/inbox/inbox";
import { isArchived } from "../../shared/inbox/inbox";
import type { GitHubComment } from "../../shared/discussions/githubComments";
import type { PullRequestSummary } from "../../shared/pullRequests/pullRequests";
import { unreadThreadCount } from "../pullRequests/conversation";
import { saveReviewReceipt } from "../pullRequests/conversationImport";
import { queryReviewByAlias } from "../reviews/reviewStore";
import {
  updateConversationStale,
  queryPullRequestRow,
  queryPullRequestStatus,
  storeOverview,
  storeSummary,
  queryViewerRequestedAt,
} from "../pullRequests/pullRequestStore";
import type { PullRequestSync } from "../pullRequests/pullRequestSync";
import { viewerReviewStatus } from "../../shared/inbox/pullRequestStatus";
import {
  followLatestReview,
  newChangesStatus,
  reviewWaitingStatus,
  acknowledgeNewChanges,
  type NewChangesVersion,
} from "./newChanges";
import { prAlias, parsePrAlias } from "../../shared/reviewAlias";
import {
  deleteAutoArchived,
  queryInboxQueue,
  queryInboxRepository,
  queryQueuedPrIds,
  upsertInboxRepository,
  upsertPersonal,
  storeQueue,
  upsertQueueError,
  upsertTrackedPr,
  updateAutoArchived,
  queryPersonal,
  queryTrackedPr,
  queryTrackedPrs,
  queryTrackedPrsByCheck,
  queryUnarchivedTrackedIds,
  updateUnarchived,
  type Personal,
  insertUserStateIfMissing,
  queryMissedReview,
} from "./inboxStore";
import { errorMessage } from "../../shared/errors";
import { forEachLimited } from "../daemon/commands";

const interval = 120_000;
const completedInterval = 30 * 60_000;
const day = 86_400_000;

/**
 * The PR inbox: each tab's list of PRs, which Biff refreshes from GitHub in the background. It also
 * holds the reader's archive and snooze choices, which never come from GitHub.
 */
export class Inbox {
  private db: Database;
  private pending = new Map<InboxTab, Promise<void>>();
  private includingArchives = new Set<InboxTab>();
  private retryAt = new Map<InboxTab, number>();
  private writes = new Map<string, Promise<ReturnType<Inbox["act"]>>>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private storage: Storage,
    private viewer: string,
    private github: Pick<
      GitHubClient,
      "searchPullRequests" | "trackedPullRequests" | "removeReviewRequest"
    >,
    private sync: PullRequestSync,
    private now: () => number = Date.now,
  ) {
    this.db = storage.db;
  }

  /** Refresh each due tab now, then every two minutes, even with no browser open. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.wake(), interval);
    this.timer.unref();
    this.wake();
  }

  /** Stop the timer, then wait for the refreshes and saves that already started. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.drain();
  }

  /**
   * Whether a tab's saved list is due for a refresh.
   *
   * It is due when the list is missing or at least `interval` old, and the wait after its last
   * failure has passed.
   */
  private isStale(tab: InboxTab): boolean {
    const saved = queryInboxQueue(this.db, tab);
    return (
      (!saved || this.now() - saved.updated_at_ms >= interval) &&
      this.now() >= (this.retryAt.get(tab) ?? 0)
    );
  }

  /** Start a refresh of each tab whose saved list is due; see `isStale`. */
  private wake(): void {
    for (const tab of ["authored", "requested"] as const) {
      if (this.isStale(tab)) void this.refresh(tab, false, false);
    }
  }

  /**
   * The tab's saved PRs, answered from SQLite without waiting on GitHub. It also writes.
   *
   * First it archives the tab's closed PRs that now qualify, because reading a reply or clearing
   * a follow-up can make one eligible between refreshes. It skips this while the tab is refreshing,
   * because the refresh archives when it ends. Then it starts a background refresh of each tab
   * whose list is due, so an open browser keeps both tabs fresh between the timer's runs.
   *
   * The list holds the PRs the last discovery returned, plus every PR the tab tracks. I.e. a PR
   * whose review request was withdrawn still lists, so it stays searchable. `truncated` says that
   * discovery hit its limit of 100 PRs. When `includeArchived` is false, the list leaves out
   * archived PRs, whether the reader or Biff archived them.
   */
  list(tab: InboxTab, includeArchived = true): InboxList {
    const saved = queryInboxQueue(this.db, tab);
    const remembered = queryTrackedPrs(this.db, tab);
    // Reading a reply or clearing a follow-up can make a PR eligible between GitHub refreshes.
    if (!this.pending.has(tab))
      this.archiveEligible(
        tab,
        remembered.map((tracked) => tracked.id),
      );
    // Browser reads also recover stale tabs between daemon ticks.
    for (const other of ["authored", "requested"] as const)
      if (this.isStale(other)) void this.refresh(other, false, false);
    const ids = saved ? queryQueuedPrIds(this.db, saved.id) : [];
    // List every PR the tab tracks, not only the last discovery's, so older PRs stay searchable.
    const contents = {
      prs: [...new Set([...ids, ...remembered.map((row) => row.id)])]
        // Building a PR takes several queries, so leave out the archived ones first.
        .filter((id) => includeArchived || !isArchived(this.archiveState(id)))
        .map((id) => this.item(id))
        .filter((pr): pr is InboxPR => Boolean(pr)),
      truncated: ids.length >= 100,
      preferences: this.preferences(tab),
    };
    return {
      ...contents,
      // Hash only the contents. The refresh state below changes with every sync. Hashing it too
      // would make the browser download an unchanged list after every sync.
      version: Bun.hash(JSON.stringify(contents)).toString(36),
      updatedAt: saved?.updated_at_ms || null,
      refreshing: this.pending.has(tab),
      error: saved?.error ?? undefined,
    };
  }

  /** The tab's repository filter, saved first when `value` is given. */
  preferences(
    tab: InboxTab,
    value?: NonNullable<InboxList["preferences"]>,
  ): NonNullable<InboxList["preferences"]> {
    if (value) upsertInboxRepository(this.db, tab, value.repository);
    return { repository: queryInboxRepository(this.db, tab) ?? "" };
  }

  /**
   * Track a PR the reader opened by URL, and refresh its details.
   *
   * Opening it restores nothing from the archive and marks nothing read.
   */
  async track(repo: string, number: number): Promise<void> {
    const [result] = await this.github.trackedPullRequests([prAlias(repo, number)]);
    if (!result) throw new Error("PR not found");
    this.db.transaction(() => this.saveRead(result))();
    await this.sync.syncDetails(result);
  }

  /**
   * Refresh one tab from GitHub. A call while the tab is refreshing joins that refresh.
   *
   * A call that wants manually archived PRs, when the running refresh skips them, runs again after
   * it. `force` reads closed PRs even before their 30-minute wait has passed.
   */
  refresh(tab: InboxTab, includeArchived = false, force = true): Promise<void> {
    const pending = this.pending.get(tab);
    if (pending)
      return includeArchived && !this.includingArchives.has(tab)
        ? pending.then(() => this.refresh(tab, true))
        : pending;
    if (includeArchived) this.includingArchives.add(tab);
    const task = this.fetch(tab, includeArchived, force)
      .catch((cause) => {
        this.retryAt.set(tab, this.now() + interval);
        upsertQueueError(this.db, tab, errorMessage(cause));
      })
      .finally(() => {
        this.pending.delete(tab);
        this.includingArchives.delete(tab);
      });
    this.pending.set(tab, task);
    return task;
  }

  /**
   * Save an archive or snooze action.
   *
   * Actions on one PR run one at a time; other PRs don't wait.
   */
  async save(id: string, action: InboxAction): Promise<ReturnType<Inbox["act"]>> {
    const task = (this.writes.get(id) ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.saveAction(id, action));
    this.writes.set(id, task);
    try {
      return await task;
    } finally {
      if (this.writes.get(id) === task) this.writes.delete(id);
    }
  }

  /**
   * Apply an archive or snooze action to the PR's saved personal state, without calling GitHub.
   *
   * Answers with the PR and its personal state before the change, which the browser's Undo sends
   * back as a `set`. `archivedAt` dates a new archive; `saveAction` passes GitHub's time for
   * removing the request.
   */
  act(
    id: string,
    action: InboxAction,
    archivedAt = this.now(),
  ): { item?: InboxPR; previous: PersonalState } {
    return this.db.transaction(() => {
      const before = queryPersonal(this.db, id);
      const next = { ...before };
      // Archiving an archived PR keeps its original time; un-archiving clears it.
      if (action.action === "set") {
        next.archivedAt = action.personal.archived ? (before.archivedAt ?? archivedAt) : null;
        next.restoredUntil = action.personal.restoredUntil;
        next.snoozeUntil = action.personal.snoozeUntil;
      } else if (action.action === "archive") next.archivedAt = before.archivedAt ?? archivedAt;
      else if (action.action === "restore") {
        next.archivedAt = null;
        next.restoredUntil = this.now() + 7 * day;
      } else if (action.action === "snooze") {
        next.snoozeUntil = this.now() + day;
      } else if (action.action === "unsnooze") next.snoozeUntil = 0;
      upsertPersonal(this.db, id, next);
      return { item: this.item(id), previous: personalState(before) };
    })();
  }

  /**
   * Save GitHub's receipt for a review Biff submitted.
   *
   * Approvers and the answered request follow from the stamped review row. GitHub's review decision
   * is not guessed; the caller refreshes the PR for it. The receipt omits inline comment IDs, so
   * the next sync reads the whole conversation even if GitHub's `updatedAt` hasn't moved.
   */
  recordReview(id: string, review: GitHubComment, seen?: NewChangesVersion): void {
    if (!queryPullRequestRow(this.db, id)) return;
    this.db.transaction(() => {
      saveReviewReceipt(this.db, id, review);
      insertUserStateIfMissing(this.db, id);
      followLatestReview(this.db, id, this.viewer, seen, review.id);
      updateConversationStale(this.db, id);
    })();
  }

  /**
   * The PR's current new-changes version, with the head the reader reviewed.
   *
   * Review submission reads it before publishing, so a push that lands meanwhile isn't marked
   * reviewed.
   */
  newChangesVersion(id: string, head: string): NewChangesVersion {
    return { head, version: newChangesStatus(this.db, id).newChangesVersion ?? 0 };
  }

  /** Mark the PR's new changes reviewed. It changes nothing on GitHub and marks no message read. */
  acknowledgeChanges(id: string, seen: NewChangesVersion): Promise<void> {
    return acknowledgeNewChanges(this.storage, id, this.viewer, seen);
  }

  /** Wait for the tab refreshes and saves that already started, before the owner closes the database. */
  async drain() {
    await Promise.all([...this.pending.values(), ...this.writes.values()]);
  }

  /**
   * Archive only after GitHub removes the viewer's review request; a failed removal saves nothing.
   *
   * The archive takes GitHub's removal time, so only a request GitHub makes after it wakes the PR.
   * A refresh that started before the removal still carries the older request, which can't.
   */
  private async saveAction(id: string, action: InboxAction): Promise<ReturnType<Inbox["act"]>> {
    const archive =
      action.action === "archive" || (action.action === "set" && action.personal.archived);
    if (!archive || this.personal(id).archived) return this.act(id, action);
    const { repo, number } = parsePrAlias(id);
    const removedAt = await this.github.removeReviewRequest(repo, number);
    return this.act(id, action, removedAt);
  }

  /**
   * Refresh one tab: discover its PRs, save the tab's list, then refresh each PR's details.
   *
   * Saving the list before the details lets a first load show PRs while their conversations still
   * load. PRs the tab already tracks stay listed after discovery stops returning them. Archiving
   * runs last, because it needs each PR's conversation to know whether anything is unread.
   */
  private async fetch(tab: InboxTab, includeArchived: boolean, force: boolean) {
    const discovered = await this.github.searchPullRequests(tab);
    const discoveredIds = new Set(discovered.map((read) => prId(read.pr)));
    // Automatic archives still need reply discovery. Only explicit manual archives opt out.
    // `remembered` is this tab's tracked PRs that discovery did not return, least
    // recently checked first (never checked counts as 0, so those lead).
    const remembered = queryTrackedPrsByCheck(this.db, tab).filter(
      (row) => !discoveredIds.has(row.id) && (includeArchived || !this.personal(row.id).archived),
    );
    // Retain all history locally, but rotate at most one batch of completed PRs per cycle.
    // This still discovers old replies without making every saved PR a two-minute subscription.
    // A closed or merged PR is due when its last check was 30 or more minutes ago (or a
    // refresh is forced). The 25 least recently checked due PRs form this cycle's
    // batch, so the batch rotates. I.e. with 60 due PRs, one cycle checks 25 and the
    // next due cycle starts with the 35 that waited.
    const completed = remembered
      .filter(
        (row) =>
          row.state !== "OPEN" &&
          (force || this.now() - (row.checked_at_ms ?? 0) >= completedInterval),
      )
      .slice(0, 25);
    // The remembered PRs to read from GitHub this cycle. Showing archived PRs reads
    // every remembered PR. Otherwise read every open one plus the closed batch.
    const missing = (
      includeArchived
        ? remembered
        : [...remembered.filter((row) => row.state === "OPEN"), ...completed]
    ).map((row) => row.id);
    const retained = missing.length ? await this.github.trackedPullRequests(missing) : [];
    const reads = [...discovered, ...retained];
    const ids = reads.map((read) => prId(read.pr));
    this.db.transaction(() => {
      for (const read of discovered) this.saveRead({ ...read, state: "OPEN", tab });
      for (const result of retained) this.saveRead({ ...result, tab });
      // A PR the reader opened by URL may have been tracked while this refresh waited on
      // GitHub. Listing every tracked PR keeps it, rather than this older answer replacing it.
      // The queue is the PRs read now, plus every unarchived PR tracked in this tab.
      // That also keeps closed PRs that were not due this cycle in the list.
      const queued = new Set([...ids, ...queryUnarchivedTrackedIds(this.db, tab)]);
      storeQueue(this.db, tab, this.now(), queued);
    })();
    this.retryAt.delete(tab);
    // Bound GitHub subprocesses even when a tab contains a hundred PRs: at most three PRs
    // refresh at once. `syncDetails` saves its own failure, so none of them throws.
    await forEachLimited(reads, 3, (read) => this.sync.syncDetails(read));
    this.archiveEligible(tab, ids);
  }

  /**
   * One PR as the inbox lists it, built from what Biff saved; undefined when the PR isn't saved.
   *
   * - `status` adds the reader's own state to GitHub's saved status: whether they approved or
   *   requested changes, whether GitHub asks them to review again after approving, and new changes.
   * - `unreadThreads` counts threads with a GitHub message, or an agent's reply in Biff, that the reader
   *   hasn't read. The PR stack shows the same count; see `unreadThreadCount`.
   * - `needsReview` holds for an open PR the reader wrote or whose review GitHub requests.
   * - `waitingOnAuthor` holds for an open PR that needs nothing from the reader, when their latest
   *   review handed it back to the author.
   * - `shipped` holds for a merged Needs Review PR that merged before the reader reviewed it or
   *   cleared their follow-ups, until they review it; see `saveMissedReview`.
   * - `autoArchivedAt` is hidden while a manual restore lasts; see `archiveState`.
   *
   * I.e. take an open PR that requests the reader's review and has unread replies in two threads.
   * It lists with `needsReview: true` and `unreadThreads: 2`, and isn't waiting on its author.
   */
  private item(id: string): InboxPR | undefined {
    const row = queryPullRequestRow(this.db, id);
    if (!row) return;
    const status = queryPullRequestStatus(this.db, id, this.viewer);
    // Derive personal approval and re-review from saved facts, not cached account-specific flags.
    if (status)
      Object.assign(status, viewerReviewStatus(status, this.viewer), newChangesStatus(this.db, id));
    const summary: PullRequestSummary = {
      number: row.number,
      title: row.title,
      url: row.url,
      repository: { nameWithOwner: row.repository },
      author: { login: row.author },
      isDraft: Boolean(row.is_draft),
      updatedAt: row.updated_at,
      ...(row.created_at === null ? {} : { createdAt: row.created_at }),
    };
    const unreadThreads = unreadThreadCount(
      this.db,
      id,
      this.viewer,
      summary.author.login,
      queryReviewByAlias(this.db, id)?.id,
    );
    const tracked = queryTrackedPr(this.db, id);
    const state = row.state ?? "OPEN";
    const needsReview =
      state === "OPEN" && (tracked?.view === "authored" || Boolean(status?.reviewRequested));
    const waiting =
      state === "OPEN" && !needsReview && !status?.viewerNewChanges
        ? reviewWaitingStatus(this.db, id)
        : {};
    const shipped = tracked?.view === "requested" ? queryMissedReview(this.db, id) : undefined;
    return {
      ...summary,
      ...waiting,
      id,
      state,
      closedAt: row.closed_at_ms ?? undefined,
      mergedAt: row.merged_at_ms ?? undefined,
      ...(shipped ? { shipped } : {}),
      ...(status ? { status } : {}),
      ...this.archiveState(id),
      needsReview,
      unreadThreads,
      followUpCount: prFollowUpCount(this.storage, id),
      refreshError: row.refresh_error ?? undefined,
    };
  }

  /**
   * Archive or un-archive the refreshed PRs automatically, then drop the archived ones from the
   * tab.
   *
   * It decides only when Biff imported the PR's current conversation completely and the last
   * refresh succeeded. So it never archives on stale data. A PR with a follow-up never archives,
   * and a manual restore holds it back for seven days.
   */
  private archiveEligible(tab: InboxTab, refreshed: string[]) {
    this.db.transaction(() => {
      for (const id of refreshed) {
        const tracked = queryTrackedPr(this.db, id);
        const item = this.item(id);
        // Decide only from a conversation imported for the PR's current GitHub update.
        // `PullRequestSync` sets `conversation_pr_updated_at` to that `updatedAt` only when it
        // imported every row, and to null when it skipped a row Biff changed meanwhile.
        if (
          !tracked ||
          !item?.status ||
          item.refreshError ||
          queryPullRequestRow(this.db, id)?.conversation_pr_updated_at !== item.updatedAt
        )
          continue;
        const approved = item.status.approvers?.some(
          (login) => login.toLowerCase() === this.viewer.toLowerCase(),
        );
        // Closed at least seven days ago. An open PR has no closure time, and
        // `now + 7 days` is never in the past, so it is never old enough.
        const oldEnough = this.now() >= (item.closedAt ?? this.now()) + 7 * day;
        // Archive a closed PR with nothing unread, no follow-ups and no active
        // restore, once the viewer approved it or a week has passed. I.e. a PR
        // merged 3 days ago archives now if the viewer approved it, otherwise on day 7.
        // An approval from before a re-request doesn't skip Shipped's week, though.
        const archive =
          item.state !== "OPEN" &&
          item.unreadThreads === 0 &&
          item.followUpCount === 0 &&
          item.personal.restoredUntil <= this.now() &&
          Boolean((approved && !item.shipped) || oldEnough);
        // Keep the first archive time; clear it when the PR no longer qualifies.
        updateAutoArchived(
          this.db,
          id,
          archive ? (tracked.auto_archived_at_ms ?? this.now()) : null,
        );
      }
      deleteAutoArchived(this.db, tab);
    })();
  }

  /**
   * Save what one GitHub query returned about a PR: its summary, overview, state and status.
   *
   * A review request newer than a manual archive wakes the PR, and ends any snooze. An outstanding
   * request is newer than any archive; see `queryViewerRequestedAt`. I.e. archived at 10:00, a request
   * at 10:05 wakes it. Replies and pushes do not.
   */
  private saveRead(read: TrackedPullRequest) {
    const id = prId(read.pr);
    storeSummary(this.db, read.pr);
    if (read.overview)
      storeOverview(this.db, read.pr.repository.nameWithOwner, read.overview, this.now());
    this.sync.saveStatus(id, read.status, read);
    upsertTrackedPr(this.db, id, read.tab, this.now());
    if (queryViewerRequestedAt(this.db, id, this.viewer) !== undefined && read.state === "OPEN")
      updateUnarchived(this.db, id);
  }

  /**
   * The parts of an inbox PR that decide whether it is archived.
   *
   * `autoArchivedAt` is undefined when Biff hasn't archived the PR, and while a manual restore lasts.
   */
  private archiveState(id: string): Pick<InboxPR, "personal" | "autoArchivedAt"> {
    const personal = this.personal(id);
    const restored = personal.restoredUntil > this.now();
    return {
      personal,
      autoArchivedAt: restored
        ? undefined
        : (queryTrackedPr(this.db, id)?.auto_archived_at_ms ?? undefined),
    };
  }

  /** The personal choices the browser sees. */
  private personal(id: string): PersonalState {
    return personalState(queryPersonal(this.db, id));
  }
}

/** Personal choices as the browser sees them, where an archive is a yes or no. */
function personalState(personal: Personal): PersonalState {
  return {
    archived: personal.archivedAt !== null,
    restoredUntil: personal.restoredUntil,
    snoozeUntil: personal.snoozeUntil,
  };
}

/** A PR's alias, which both tabs share. Repository names are lowercased, as GitHub ignores case. */
function prId(pr: PullRequestSummary) {
  return prAlias(pr.repository.nameWithOwner, pr.number);
}
