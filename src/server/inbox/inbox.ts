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
} from "../../shared/inbox/inbox";
import { isArchived } from "../../shared/inbox/inbox";
import type { GitHubComment } from "../../shared/discussions/githubComments";
import type { PullRequestSummary } from "../../shared/pullRequests/pullRequests";
import { unreadThreadCount } from "../pullRequests/conversation";
import { saveReviewReceipt } from "../pullRequests/conversationImport";
import { queryReviewByAlias } from "../stores/reviewStore";
import {
  updateConversationStale,
  queryPullRequestRow,
  queryPullRequestStatus,
} from "../stores/prStore";
import type { PullRequestSync } from "../pullRequests/pullRequestSync";
import { viewerReviewStatus } from "../../shared/inbox/pullRequestStatus";
import {
  followLatestReview,
  newChangesStatus,
  reviewWaitingStatus,
  acknowledgeNewChanges,
  type NewChangesVersion,
} from "./newChanges";
import { parsePrAlias } from "../../shared/reviews/reviewAliases";
import { queryInboxQueue } from "../stores/inboxQueueStore";
import { queryInboxRepository, upsertInboxRepository } from "../stores/inboxPreferenceStore";
import { queryQueuedPrIds } from "../stores/inboxQueuePrStore";
import {
  upsertPersonal,
  queryPersonal,
  type Personal,
  insertUserStateIfMissing,
  queryMissedReview,
} from "../stores/prUserStateStore";
import {
  updateAutoArchived,
  queryTrackedPr,
  queryTrackedPrs,
  type InboxTrackedPrRow,
} from "../stores/inboxTrackedPrStore";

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
    const remembered = queryTrackedPrs(this.db, tab);
    this.archiveEligible(remembered);
    this.sync.refreshStaleTabs();
    const ids = saved ? queryQueuedPrIds(this.db, saved.id) : [];
    // List every PR the tab tracks, not only the last search's, so older PRs stay searchable.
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
   * Archive or un-archive a tab's PRs automatically.
   *
   * It decides only when Biff imported the PR's current conversation completely and the last
   * refresh succeeded. So it never archives on stale data. A PR with a follow-up never archives,
   * and a manual restore holds it back for seven days.
   */
  private archiveEligible(prs: InboxTrackedPrRow[]) {
    this.db.transaction(() => {
      for (const tracked of prs) {
        const id = tracked.id;
        const item = this.item(id);
        // Decide only from a conversation imported for the PR's current GitHub update.
        // `PullRequestSync` sets `conversation_pr_updated_at` to that `updatedAt` only when it
        // imported every row, and to null when it skipped a row Biff changed meanwhile.
        if (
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
    })();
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
