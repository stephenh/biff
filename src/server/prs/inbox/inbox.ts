import { prFollowUpCount } from "../../reviews/followUps";
import type { Database } from "bun:sqlite";
import type { Storage } from "../../database/storage";
import type { GitHubClient } from "../../github/githubClient";
import type { InboxAction, InboxPR, InboxList, InboxTab } from "../../../shared/prs/inbox/inbox";
import { isArchived } from "../../../shared/prs/inbox/inbox";
import { applyPrUserAction, type PrUserState } from "../../../shared/prs/prUserState";
import type { GitHubComment } from "../../../shared/reviews/githubComments";
import type { PullRequestSummary } from "../../../shared/prs/prs";
import { unreadThreadCount } from "../prConversation";
import { saveReviewReceipt } from "../prReviews";
import { queryReviewByAlias } from "../../stores/reviewStore";
import {
  updateConversationStale,
  queryPullRequestRow,
  queryPullRequestStatus,
} from "../../stores/prStore";
import type { PullRequestSync } from "../prSync";
import { viewerReviewStatus } from "../../../shared/prs/inbox/pullRequestStatus";
import {
  followLatestReview,
  newChangesStatus,
  reviewWaitingStatus,
  acknowledgeNewChanges,
  type NewChangesVersion,
} from "../prUserState";
import { parsePrAlias } from "../../../shared/reviews/reviewAliases";
import { queryInboxQueue } from "../../stores/inboxQueueStore";
import { queryInboxRepository, upsertInboxRepository } from "../../stores/inboxPreferenceStore";
import { queryQueuedPrIds } from "../../stores/inboxQueuePrStore";
import {
  upsertPersonal,
  queryPersonal,
  type Personal,
  insertUserStateIfMissing,
  queryMissedReview,
} from "../../stores/prUserStateStore";
import {
  updateAutoArchived,
  queryTrackedPr,
  queryTrackedPrs,
  type InboxTrackedPrRow,
} from "../../stores/inboxTrackedPrStore";

const day = 86_400_000;

/**
 * The PR inbox: it lists each tab's PRs from SQLite, where `PullRequestSync` saves them. It also holds the
 * reader's archive and snooze choices, which never come from GitHub.
 */
export class Inbox {
  private db: Database;
  private writes = new Map<string, Promise<ReturnType<Inbox["act"]>>>();

  constructor(
    private storage: Storage,
    private viewer: string,
    private github: Pick<GitHubClient, "removeReviewRequest">,
    private sync: PullRequestSync,
    private now: () => number = Date.now,
  ) {
    this.db = storage.db;
  }

  /**
   * The tab's saved PRs, answered from SQLite without waiting on GitHub. It also writes.
   *
   * First it archives the tab's closed PRs that now qualify. A refresh, a read reply or a cleared follow-up
   * can each make one eligible. Then it starts a background refresh of each tab whose list is due, so an
   * open browser keeps both tabs fresh between the timer's runs.
   *
   * The list holds the PRs from GitHub's last search, plus every PR the tab tracks. I.e. a PR whose review
   * request was withdrawn still lists, so it stays searchable. `truncated` says that the search hit its
   * limit of 100 PRs. When `includeArchived` is false, the list leaves out archived PRs, whether the reader or Biff
   * archived them.
   */
  list(tab: InboxTab, includeArchived = true): InboxList {
    const saved = queryInboxQueue(this.db, tab);
    const ids = saved ? queryQueuedPrIds(this.db, saved.id) : [];
    const prs = this.db.transaction(() => {
      const tracked = new Map(queryTrackedPrs(this.db, tab).map((row) => [row.id, row]));
      // Keep GitHub's search order, then append other tracked PRs so they stay searchable.
      const items: InboxPR[] = [];
      for (const id of new Set([...ids, ...tracked.keys()])) {
        const item = this.item(id, tracked.get(id), includeArchived);
        if (item) items.push(item);
      }
      return items;
    })();
    this.sync.refreshStaleTabs();
    const contents = {
      prs,
      truncated: ids.length >= 100,
      preferences: this.preferences(tab),
    };
    return {
      ...contents,
      // Hash only the contents. The refresh state below changes with every sync. Hashing it too
      // would make the browser download an unchanged list after every sync.
      version: Bun.hash(JSON.stringify(contents)).toString(36),
      updatedAt: saved?.updated_at_ms || null,
      refreshing: this.sync.tabState(tab).refreshing,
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
  track(repo: string, number: number): Promise<void> {
    return this.sync.track(repo, number);
  }

  /** Refresh one tab when the reader presses Retry; see `PullRequestSync.refreshTab`. */
  refresh(tab: InboxTab, includeArchived = false): Promise<void> {
    return this.sync.refreshTab(tab, includeArchived);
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
  ): { item?: InboxPR; previous: PrUserState } {
    return this.db.transaction(() => {
      const before = queryPersonal(this.db, id);
      const previous = personalState(before);
      const next =
        action.action === "set"
          ? action.personal
          : applyPrUserAction(previous, action.action, this.now());
      upsertPersonal(this.db, id, {
        // Keep the original archive time so a repeated archive can't hide a newer review request.
        archivedAt: next.archived ? (before.archivedAt ?? archivedAt) : null,
        restoredUntil: next.restoredUntil,
        snoozeUntil: next.snoozeUntil,
      });
      return { item: this.item(id), previous };
    })();
  }

  /**
   * Save GitHub's receipt for a submitted review. Return false if Biff has no PR row yet.
   *
   * Approvers and the answered request follow from the stamped review row. GitHub's review decision
   * is not guessed; the caller refreshes the PR for it. The receipt omits inline comment IDs, so
   * the next sync reads the whole conversation even if GitHub's `updatedAt` hasn't moved.
   */
  recordReview(id: string, review: GitHubComment, seen?: NewChangesVersion): boolean {
    return this.db.transaction(() => {
      if (!queryPullRequestRow(this.db, id)) return false;
      saveReviewReceipt(this.db, id, review);
      insertUserStateIfMissing(this.db, id);
      followLatestReview(this.db, id, this.viewer, seen, review.id);
      updateConversationStale(this.db, id);
      return true;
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

  /** Wait for the running saves and refreshes, before the owner closes the database. */
  async drain() {
    await Promise.all([this.sync.drain(), ...this.writes.values()]);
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
   * Return undefined if Biff hasn't saved the PR or the caller excludes archived PRs and this PR is archived.
   * Only the tab that tracks the PR passes `trackedInTab` and updates its automatic archive time.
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
   * - Biff omits `autoArchivedAt` while a manual restore lasts.
   *
   * I.e. take an open PR that requests the reader's review and has unread replies in two threads.
   * It lists with `needsReview: true` and `unreadThreads: 2`, and isn't waiting on its author.
   */
  private item(
    id: string,
    trackedInTab?: InboxTrackedPrRow,
    includeArchived = true,
  ): InboxPR | undefined {
    const row = queryPullRequestRow(this.db, id);
    if (!row) return;
    // An action or a search result from another tab still needs the original tab's saved state.
    const tracked = trackedInTab ?? queryTrackedPr(this.db, id);
    const now = this.now();
    const personal = this.personal(id);
    const archive = {
      personal,
      autoArchivedAt:
        personal.restoredUntil > now ? undefined : (tracked?.auto_archived_at_ms ?? undefined),
    };
    const state = row.state ?? "OPEN";
    // Only check an open PR if it still has an archive time from before it reopened.
    // Wait for a complete, successful refresh so Biff never archives a PR based on stale replies.
    const checkArchive =
      trackedInTab &&
      (state !== "OPEN" || trackedInTab.auto_archived_at_ms !== null) &&
      !row.refresh_error &&
      row.conversation_pr_updated_at === row.updated_at;
    // Skip the remaining queries if this poll can't bring the PR back into view.
    if (!checkArchive && !includeArchived && isArchived(archive)) return;

    const status = queryPullRequestStatus(this.db, row, this.viewer);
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
    const needsReview =
      state === "OPEN" && (tracked?.view === "authored" || Boolean(status?.reviewRequested));
    const waiting =
      state === "OPEN" && !needsReview && !status?.viewerNewChanges
        ? reviewWaitingStatus(this.db, id)
        : {};
    const shipped = tracked?.view === "requested" ? queryMissedReview(this.db, id) : undefined;
    const item: InboxPR = {
      ...summary,
      ...waiting,
      id,
      state,
      closedAt: row.closed_at_ms ?? undefined,
      mergedAt: row.merged_at_ms ?? undefined,
      ...(shipped ? { shipped } : {}),
      ...(status ? { status } : {}),
      ...archive,
      needsReview,
      unreadThreads,
      followUpCount: prFollowUpCount(this.storage, id),
      refreshError: row.refresh_error ?? undefined,
    };
    if (checkArchive) this.archiveEligible(trackedInTab, item, now);
    return includeArchived || !isArchived(item) ? item : undefined;
  }

  /** Save or clear the automatic archive time and show the change in this poll. */
  private archiveEligible(tracked: InboxTrackedPrRow, item: InboxPR, now: number): void {
    if (!item.status) return;
    const oldEnough = item.closedAt !== undefined && now >= item.closedAt + 7 * day;
    // If the reader approved the PR, skip the week after it closes unless it belongs in Shipped.
    const archive =
      item.state !== "OPEN" &&
      item.unreadThreads === 0 &&
      item.followUpCount === 0 &&
      item.personal.restoredUntil <= now &&
      ((item.status.viewerHasApproved && !item.shipped) || oldEnough);
    // Keep the first archive time so an unchanged poll needs no write.
    const archivedAt = archive ? (tracked.auto_archived_at_ms ?? now) : null;
    if (archivedAt === tracked.auto_archived_at_ms) return;
    updateAutoArchived(this.db, item.id, archivedAt);
    item.autoArchivedAt = archivedAt ?? undefined;
  }

  /** The personal choices the browser sees. */
  private personal(id: string): PrUserState {
    return personalState(queryPersonal(this.db, id));
  }
}

/** Personal choices as the browser sees them, where an archive is a yes or no. */
function personalState(personal: Personal): PrUserState {
  return {
    archived: personal.archivedAt !== null,
    restoredUntil: personal.restoredUntil,
    snoozeUntil: personal.snoozeUntil,
  };
}
