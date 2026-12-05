import { findOrCreateReview, commentReadsByAlias, findReview } from "./reviewStore";
import { needsFollowUpDiff, beginHunkReconciliation, parsePatchHunks } from "./logicalHunks";
import { clearAbsentPrFollowUps, reconcileFollowUpThreads, followUps } from "./followUps";
import type { Database } from "bun:sqlite";
import type { Storage } from "./storage";
import type { ThreadSync } from "./threadSync";
import type { GitHub } from "./github";
import { randomUUID } from "node:crypto";
import type {
  InboxAction,
  InboxPR,
  InboxList,
  PersonalState,
  InboxTab,
  TrackedPullRequest,
} from "../shared/inbox";
import type { DiscussionComment, PullRequestSummary } from "../shared/types";
import { commentReadKey, relevantComments } from "../shared/commentActivity";
import { autoReadComments } from "./reviewStore";
import { PrActivity, viewerRequestedAt } from "./prActivity";
import { notifyDiscussion } from "./discussionThreads";
import { viewerReviewStatus } from "../shared/pullRequestStatus";
import {
  registerReviewChanges,
  observeReviewChanges,
  reviewChangesStatus,
  reviewWaitingStatus,
  needsReviewChangesBaseline,
  acknowledgeReviewChanges,
  type ReviewChangesReceipt,
} from "./reviewChanges";
import { prAlias, parsePrAlias } from "../shared/reviewAlias";

/** What the inbox reads from and asks of GitHub. `GitHub` implements it; tests use one stateful fake. */
export type InboxSource = Pick<
  GitHub,
  | "dashboard"
  | "dashboardActivity"
  | "trackedPullRequests"
  | "verifiedPrDiff"
  | "removeReviewRequest"
> & { threadSync: Pick<ThreadSync, "refresh"> };
interface StoredPR {
  id: string;
  number: number;
  title: string;
  url: string;
  repository: string;
  author: string;
  is_draft: number;
  updated_at: string;
  created_at: string | null;
  activity_updated: string | null;
  activity_error: string | null;
}
interface StoredPersonal {
  archived_at_ms: number | null;
  restored_until_ms: number;
  snooze_until_ms: number;
}
interface StoredUndo {
  before_archived_at_ms: number | null;
  before_restored_until_ms: number;
  before_snooze_until_ms: number;
  after_archived_at_ms: number | null;
  after_restored_until_ms: number;
  after_snooze_until_ms: number;
  expires_at_ms: number;
}
/** Personal choices as stored: `archivedAt` is when the reader archived the PR, or null. */
interface Personal {
  archivedAt: number | null;
  restoredUntil: number;
  snoozeUntil: number;
}
interface StoredQueue {
  id: number;
  updated_at_ms: number;
  error: string | null;
}
interface TrackedPR {
  id: string;
  /** The column keeps its original name; it holds the inbox tab. */
  view: InboxTab;
  state: TrackedPullRequest["state"];
  closed_at_ms: number | null;
  auto_archived_at_ms: number | null;
}
const interval = 120_000;
const completedInterval = 30 * 60_000;
const day = 86_400_000;

/** Separate GitHub snapshots from durable personal choices in one local inbox database. */
export class Inbox {
  private db: Database;
  private activities: PrActivity;
  private pending = new Map<InboxTab, Promise<void>>();
  private includingArchives = new Set<InboxTab>();
  private details = new Map<string, Promise<void>>();
  private retryAt = new Map<InboxTab, number>();
  private activityVersions = new Map<string, number>();
  private writes = new Map<string, Promise<ReturnType<Inbox["act"]>>>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private storage: Storage,
    private viewer: string,
    private source: InboxSource,
    private now: () => number = Date.now,
  ) {
    this.db = storage.db;
    this.activities = new PrActivity(storage.db);
  }

  /** Keep both inbox tabs warm without requiring an open browser. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.wake(), interval);
    this.timer.unref();
    this.wake();
  }

  /** Stop scheduling before draining admitted refreshes. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.drain();
  }

  /** Polling and explicit refreshes share the same per-tab admission guard. */
  private wake(): void {
    for (const tab of ["authored", "requested"] as const) {
      const saved = this.db
        .query<StoredQueue, [string]>("SELECT * FROM inbox_queues WHERE queue_view=?")
        .get(tab);
      if (
        (!saved || this.now() - saved.updated_at_ms >= interval) &&
        this.now() >= (this.retryAt.get(tab) ?? 0)
      )
        void this.refresh(tab, false, false);
    }
  }

  /**
   * Return active and archived snapshots synchronously; only background jobs talk to GitHub.
   *
   * Automatic archives still refresh for reply discovery; manual archives opt out.
   */
  list(tab: InboxTab): InboxList {
    const saved = this.db
      .query<StoredQueue, [string]>("SELECT * FROM inbox_queues WHERE queue_view=?")
      .get(tab);
    const remembered = this.db
      .query<TrackedPR, [string]>("SELECT * FROM inbox_tracked_prs WHERE view=?")
      .all(tab);
    // Message receipts and local follow-ups can change eligibility between GitHub refreshes.
    if (!this.pending.has(tab))
      this.archiveEligible(
        tab,
        remembered.map((tracked) => tracked.id),
      );
    // Browser reads also recover stale tabs between daemon ticks.
    for (const other of ["authored", "requested"] as const) {
      const snapshot =
        other === tab
          ? saved
          : this.db
              .query<StoredQueue, [string]>("SELECT * FROM inbox_queues WHERE queue_view=?")
              .get(other);
      if (
        (!snapshot || this.now() - snapshot.updated_at_ms >= interval) &&
        this.now() >= (this.retryAt.get(other) ?? 0)
      )
        void this.refresh(other, false, false);
    }
    const ids = saved
      ? this.db
          .query<{ pr_id: string }, [number]>(
            "SELECT pr_id FROM inbox_queue_prs WHERE queue_id=? ORDER BY pr_id",
          )
          .all(saved.id)
          .map((row) => row.pr_id)
      : [];
    // Keep history searchable independently of current discovery membership.
    return {
      prs: [...new Set([...ids, ...remembered.map((row) => row.id)])]
        .map((id) => this.item(id))
        .filter((pr): pr is InboxPR => Boolean(pr)),
      updatedAt: saved?.updated_at_ms || null,
      refreshing: this.pending.has(tab),
      error: saved?.error ?? undefined,
      truncated: ids.length >= 100,
      preferences: this.preferences(tab),
    };
  }

  /** Keep repository choices across browsers and server restarts. */
  preferences(
    tab: InboxTab,
    value?: NonNullable<InboxList["preferences"]>,
  ): NonNullable<InboxList["preferences"]> {
    if (value)
      this.db
        .query(
          "INSERT INTO inbox_preferences (queue_view, repository) VALUES (?, ?) ON CONFLICT(queue_view) DO UPDATE SET repository=excluded.repository",
        )
        .run(tab, value.repository);
    const saved = this.db
      .query<{ repository: string }, [string]>(
        "SELECT repository FROM inbox_preferences WHERE queue_view=?",
      )
      .get(tab);
    return { repository: saved?.repository ?? "" };
  }

  /** Remember a URL-opened PR without treating navigation as Restore or Mark read. */
  async track(repo: string, number: string): Promise<void> {
    const [result] = await this.source.trackedPullRequests([prAlias(repo, number)]);
    if (!result) throw new Error("PR not found");
    this.db.transaction(() => {
      this.saveSummary(result.pr);
      this.saveTracking(result);
    })();
    await this.refreshActivity(result.pr);
  }

  /** Deduplicate tab polling, focus refreshes, and explicit refresh buttons. */
  refresh(tab: InboxTab, includeArchived = false, force = true): Promise<void> {
    const pending = this.pending.get(tab);
    if (pending)
      return includeArchived && !this.includingArchives.has(tab)
        ? pending.then(() => this.refresh(tab, true))
        : pending;
    if (includeArchived) this.includingArchives.add(tab);
    const task = this.fetch(tab, includeArchived, force)
      .catch((error) => {
        this.retryAt.set(tab, this.now() + interval);
        this.db
          .query(
            "INSERT INTO inbox_queues(queue_view, updated_at_ms, error) VALUES (?, 0, ?) ON CONFLICT(queue_view) DO UPDATE SET error=excluded.error",
          )
          .run(tab, error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        this.pending.delete(tab);
        this.includingArchives.delete(tab);
      });
    this.pending.set(tab, task);
    return task;
  }

  /** Serialize personal writes per PR while other reviews and tab refreshes remain usable. */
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
   * Apply personal choices independently of GitHub snapshots.
   *
   * Undo compares the saved personal state so an old tab cannot overwrite a newer decision.
   * `archivedAt` dates a new archive; `saveAction` passes GitHub's time for removing the request.
   */
  act(
    id: string,
    action: InboxAction,
    archivedAt = this.now(),
  ): { item?: InboxPR; undo?: string; previous?: PersonalState } {
    return this.db.transaction(() => {
      const before = this.storedPersonal(id);
      const next = { ...before };
      let undo: string | undefined;
      if (action.action === "undo") {
        const saved = this.db
          .query<StoredUndo, [string, string]>("SELECT * FROM undo WHERE token=? AND id=?")
          .get(action.token, id);
        if (!saved || saved.expires_at_ms < this.now()) throw new Error("Undo has expired");
        if (
          before.archivedAt !== saved.after_archived_at_ms ||
          before.restoredUntil !== saved.after_restored_until_ms ||
          before.snoozeUntil !== saved.after_snooze_until_ms
        )
          throw new Error("This PR changed since that action; use its current actions instead");
        this.savePersonal(id, {
          archivedAt: saved.before_archived_at_ms,
          restoredUntil: saved.before_restored_until_ms,
          snoozeUntil: saved.before_snooze_until_ms,
        });
        this.db.query("DELETE FROM undo WHERE token=?").run(action.token);
        return { item: this.item(id) };
      }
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
        next.snoozeUntil = this.now() + 86_400_000;
      } else if (action.action === "unsnooze") next.snoozeUntil = 0;
      this.savePersonal(id, next);
      undo = randomUUID();
      this.db.query("DELETE FROM undo WHERE expires_at_ms < ?").run(this.now());
      this.db
        .query(`INSERT INTO undo (token, id, before_archived_at_ms, before_restored_until_ms, before_snooze_until_ms,
        after_archived_at_ms, after_restored_until_ms, after_snooze_until_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          undo,
          id,
          before.archivedAt,
          before.restoredUntil,
          before.snoozeUntil,
          next.archivedAt,
          next.restoredUntil,
          next.snoozeUntil,
          this.now() + 60_000,
        );
      return { item: this.item(id), undo, previous: personalState(before) };
    })();
  }

  /** Apply GitHub's publication receipt without fetching the PR again. */
  recordReview(id: string, review: DiscussionComment, receipt?: ReviewChangesReceipt): void {
    const activity = this.activities.get(id, this.viewer);
    if (!activity) {
      if (this.stored(id)) {
        this.db.transaction(() => {
          this.activities.review(id, review);
          registerReviewChanges(this.db, id, this.viewer);
          observeReviewChanges(this.db, id, this.viewer, receipt, review.id);
        })();
        this.activityVersions.set(id, (this.activityVersions.get(id) ?? 0) + 1);
      }
      return;
    }
    const actor = review.user.login;
    const ownReview = actor.toLowerCase() === this.viewer.toLowerCase();
    if (ownReview) activity.reviewRequested = false;
    if (review.state === "APPROVED" || review.state === "CHANGES_REQUESTED") {
      activity.approvers = (activity.approvers ?? []).filter(
        (login) => login.toLowerCase() !== actor.toLowerCase(),
      );
      if (review.state === "APPROVED") activity.approvers.push(actor);
      // Approval cannot prove that another reviewer's requested changes were satisfied.
      if (review.state === "CHANGES_REQUESTED" || activity.reviewDecision !== "CHANGES_REQUESTED")
        activity.reviewDecision = review.state;
    }
    // The receipt omits inline comment IDs. Keep the next normal refresh responsible
    // for loading them even when GitHub's updatedAt has not advanced yet.
    this.db.transaction(() => {
      this.activities.save(id, { ...activity, reuseDiscussion: true });
      this.activities.review(id, review);
      registerReviewChanges(this.db, id, this.viewer);
      observeReviewChanges(this.db, id, this.viewer, receipt, review.id);
      this.db.query("UPDATE prs SET activity_updated=NULL WHERE id=?").run(id);
    })();
    this.activityVersions.set(id, (this.activityVersions.get(id) ?? 0) + 1);
  }

  /** Pin review acknowledgment before publication starts, using the already authenticated inbox reader. */
  reviewChangesReceipt(id: string, head: string): ReviewChangesReceipt {
    return { head, version: reviewChangesStatus(this.db, id, this.viewer).newChangesVersion ?? 0 };
  }

  /** Explicit acknowledgment changes only Biff's attention, never GitHub requests or message receipts. */
  acknowledgeChanges(id: string, receipt: ReviewChangesReceipt): Promise<void> {
    return acknowledgeReviewChanges(this.storage, id, this.viewer, receipt);
  }

  /** Finish refresh work before the owner closes the shared database. */
  async drain() {
    await Promise.all([
      ...this.pending.values(),
      ...this.details.values(),
      ...this.writes.values(),
    ]);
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
    const removedAt = await this.source.removeReviewRequest(repo, number);
    return this.act(id, action, removedAt);
  }

  /**
   * Publish tab membership before fetching details so cold starts progressively populate.
   *
   * Discovery finds new requests; remembered membership survives request removal.
   * Refresh discussions before deciding whether a closed review has unread activity.
   */
  private async fetch(tab: InboxTab, includeArchived: boolean, force: boolean) {
    const activityVersions = new Map(this.activityVersions);
    const discovered = await this.source.dashboard(tab);
    const discoveredIds = new Set(discovered.map(prId));
    // Automatic archives still need reply discovery. Only explicit manual archives opt out.
    // `remembered` is this tab's tracked PRs that discovery did not return, least
    // recently checked first (never checked counts as 0, so those lead).
    const remembered = this.db
      .query<
        { id: string; state: string; checked_at_ms: number | null },
        [string]
      >(`SELECT id,state,checked_at_ms
      FROM inbox_tracked_prs WHERE view=? ORDER BY coalesce(checked_at_ms,0),id`)
      .all(tab)
      .filter(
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
    const retained = missing.length ? await this.source.trackedPullRequests(missing) : [];
    const rows = [...discovered, ...retained.map((result) => result.pr)];
    this.db.transaction(() => {
      for (const row of discovered) this.saveTracking({ pr: row, state: "OPEN", tab });
      for (const result of retained) this.saveTracking({ ...result, tab });
      for (const row of rows) this.saveSummary(row);
      // A URL submission may finish while GitHub is loading. Include its newly
      // registered membership instead of overwriting it with the older snapshot.
      // The queue is the PRs read now, plus every unarchived PR tracked in this tab.
      // That also keeps closed PRs that were not due this cycle in the list.
      const ids = new Set([
        ...rows.map(prId),
        ...this.db
          .query<{ id: string }, [string]>(
            "SELECT id FROM inbox_tracked_prs WHERE view=? AND auto_archived_at_ms IS NULL",
          )
          .all(tab)
          .map((row) => row.id),
      ]);
      const queue = this.db
        .query<
          { id: number },
          [string, number]
        >(`INSERT INTO inbox_queues (queue_view, updated_at_ms) VALUES (?, ?)
        ON CONFLICT(queue_view) DO UPDATE SET updated_at_ms=excluded.updated_at_ms, error=NULL RETURNING id`)
        .get(tab, this.now())!;
      this.db.query("DELETE FROM inbox_queue_prs WHERE queue_id=?").run(queue.id);
      const add = this.db.query(
        "INSERT INTO inbox_queue_prs (queue_id, pr_id) SELECT ?, id FROM prs WHERE id=?",
      );
      for (const id of ids) add.run(queue.id, id);
    })();
    this.retryAt.delete(tab);
    // Bound GitHub subprocesses even when a tab contains a hundred PRs.
    // Start up to three workers that each take the next PR from a shared list until
    // it is empty, so at most three refreshes run at once. Fewer PRs start fewer workers.
    const remaining = [...rows];
    await Promise.all(
      Array.from({ length: Math.min(3, rows.length) }, async () => {
        for (let row = remaining.shift(); row; row = remaining.shift())
          await this.refreshActivity(row, activityVersions.get(prId(row)) ?? 0);
      }),
    );
    this.archiveEligible(tab, rows.map(prId));
  }

  /** Refresh changed discussions; check status is also fetched on each tab refresh. */
  private refreshActivity(
    row: PullRequestSummary,
    activityVersion = this.activityVersions.get(prId(row)) ?? 0,
  ): Promise<void> {
    const id = prId(row);
    const existing = this.details.get(id);
    if (existing) return existing;
    const task = this.fetchActivity(row, activityVersion)
      .catch((error) => {
        this.db
          .query("UPDATE prs SET activity_error=? WHERE id=?")
          .run(error instanceof Error ? error.message : String(error), id);
      })
      .finally(() => this.details.delete(id));
    this.details.set(id, task);
    return task;
  }

  /** Refresh discussion snapshots and persist automatic bot receipts before publishing unread counts. */
  private async fetchActivity(row: PullRequestSummary, activityVersion: number) {
    const id = prId(row);
    const stored = this.stored(id)!;
    registerReviewChanges(this.db, id, this.viewer);
    observeReviewChanges(this.db, id, this.viewer);
    // GitHub's timestamp is only an invalidation hint, never an unread marker.
    const reusable =
      stored.activity_updated === row.updatedAt && !stored.activity_error
        ? this.activities.get(id, this.viewer)
        : undefined;
    const activity = await this.source.dashboardActivity(
      row.repository.nameWithOwner,
      String(row.number),
      reusable,
    );
    // Allocate through the shared progress writer before synchronous discussion persistence.
    if (activity.events.length) await findOrCreateReview(this.storage, id);
    await autoReadComments(this.storage, id, activity.events);
    // A PR nobody has opened in Biff has no review, and so no follow-ups to refresh.
    const review = findReview(this.db, id);
    if (review && needsFollowUpDiff(this.storage, review.id, activity.head)) {
      // The reconciliation token rejects this write if a merge moves the PR to another review meanwhile.
      const token = beginHunkReconciliation(this.storage, review.id, "pr");
      const diff = await this.source.verifiedPrDiff(
        row.repository.nameWithOwner,
        String(row.number),
        activity.head,
      );
      // Follow-ups only need presence, so this skips import-only classification. It must not
      // record an unclassified comparison, or the next classified one would miss new changes.
      const hunks = await parsePatchHunks(diff.patch, activity.head);
      await clearAbsentPrFollowUps(this.storage, review.id, hunks, token);
    }
    // Look again after the GitHub request above, in case a merge moved the PR to another review.
    const current = findReview(this.db, id);
    if (current)
      await reconcileFollowUpThreads(
        this.storage,
        current.id,
        activity.events
          .filter((event) => event.key.startsWith("inline:"))
          .map((event) => Number(event.key.slice(7))),
        activity.startedAt ?? Date.now(),
      );
    if ((this.activityVersions.get(id) ?? 0) === activityVersion) {
      this.db.transaction(() => {
        const fresh = this.activities.save(id, activity);
        // Replies and pushes do not wake manual archives. Only a review request GitHub made after
        // the archive does, and it also ends any snooze. An outstanding request is newer than any
        // archive; see `viewerRequestedAt`. I.e. archived at 10:00, a request at 10:05 wakes it.
        if (
          viewerRequestedAt(this.db, id, this.viewer) !== undefined &&
          this.tracked(id)?.state === "OPEN"
        )
          this.db
            .query(`UPDATE pr_user_state SET archived_at_ms=NULL, snooze_until_ms=0, restored_until_ms=0
            WHERE id=? AND archived_at_ms IS NOT NULL`)
            .run(id);
        this.db
          .query("UPDATE prs SET status_refreshed_at_ms=?,status_viewer=? WHERE id=?")
          .run(this.now(), this.viewer, id);
        observeReviewChanges(this.db, id, this.viewer);
        this.db
          .query("UPDATE prs SET activity_updated=?, activity_error=NULL WHERE id=?")
          .run(fresh ? row.updatedAt : null, id);
      })();
      // Importing the conversation may have published local messages that open discussions show.
      if (activity.conversation) notifyDiscussion(this.storage);
    }
    // First-time imported reviews need a quiet comparison baseline, even without inline threads.
    if (needsReviewChangesBaseline(this.db, id) && this.tracked(id)?.state === "OPEN") {
      await this.source.threadSync.refresh(row.repository.nameWithOwner, String(row.number));
    }
  }

  /** Unread comes only from message receipts; review work includes requests and new reviewable code. */
  private item(id: string): InboxPR | undefined {
    const row = this.stored(id);
    if (!row) return;
    const personal = this.personal(id);
    const activity = this.activities.get(id, this.viewer);
    // Derive personal approval and re-review from saved facts, not cached account-specific flags.
    if (activity)
      Object.assign(
        activity,
        viewerReviewStatus(activity, this.viewer),
        reviewChangesStatus(this.db, id, this.viewer),
      );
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
    const commentReads = new Set(commentReadsByAlias(this.storage, id));
    const unreadThreads = activity
      ? new Set(
          relevantComments(activity.events, this.viewer, summary.author.login)
            .filter((event) => !commentReads.has(commentReadKey(event)))
            .map((event) => event.thread ?? event.key),
        ).size
      : 0;
    const tracked = this.tracked(id);
    const state = tracked?.state ?? "OPEN";
    const needsReview =
      state === "OPEN" && (tracked?.view === "authored" || Boolean(activity?.reviewRequested));
    const waiting =
      state === "OPEN" && !needsReview && !activity?.viewerNewChanges
        ? reviewWaitingStatus(this.db, id, this.viewer)
        : {};
    const autoArchivedAt =
      personal.restoredUntil > this.now() ? undefined : (tracked?.auto_archived_at_ms ?? undefined);
    return {
      ...summary,
      ...waiting,
      id,
      state,
      closedAt: tracked?.closed_at_ms ?? undefined,
      autoArchivedAt,
      activity,
      personal,
      needsReview,
      unreadThreads,
      followUpCount: this.followUpCount(id),
      unread: unreadThreads > 0,
      activityError: row.activity_error ?? undefined,
    };
  }

  /** Follow-up flags visible on a PR, or none when nobody has opened it in Biff. */
  private followUpCount(id: string): number {
    const review = findReview(this.db, id);
    return review ? followUps(this.storage, review.id, "pr").length : 0;
  }

  /** Record GitHub's closure time once; missing timestamps must not restart the clock on every poll. */
  private saveTracking(result: TrackedPullRequest) {
    const id = prId(result.pr);
    const timestamp = Date.parse(result.closedAt ?? "");
    // An open PR has no closure time. A closed one uses GitHub's time when it parses.
    // Without one, keep the time saved earlier, or start the clock now the first time.
    const closedAt =
      result.state === "OPEN"
        ? null
        : Number.isFinite(timestamp)
          ? timestamp
          : (this.tracked(id)?.closed_at_ms ?? this.now());
    this.db
      .query(`INSERT INTO inbox_tracked_prs (id, view, state, closed_at_ms, checked_at_ms) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state, closed_at_ms=excluded.closed_at_ms,
      checked_at_ms=excluded.checked_at_ms, auto_archived_at_ms=CASE WHEN excluded.state='OPEN' THEN NULL ELSE inbox_tracked_prs.auto_archived_at_ms END`)
      .run(id, result.tab, result.state, closedAt, this.now());
    if (result.state !== "OPEN")
      this.db.query("UPDATE pr_user_state SET waiting_on_author=0 WHERE id=?").run(id);
  }

  /**
   * Archive completed reviews only after current activity and follow-ups are known.
   *
   * Failed activity fetches retain the previous visibility. Explicit follow-ups
   * never expire, and a manually restored PR gets seven days from that action.
   */
  private archiveEligible(tab: InboxTab, refreshed: string[]) {
    this.db.transaction(() => {
      for (const id of refreshed) {
        const tracked = this.tracked(id);
        const item = this.item(id);
        // Decide only from activity fetched for the PR's current GitHub update.
        // `fetchActivity` sets `activity_updated` to that `updatedAt` only when its
        // snapshot saved cleanly, and to null when a newer discussion change won.
        if (
          !tracked ||
          !item?.activity ||
          item.activityError ||
          this.stored(id)?.activity_updated !== item.updatedAt
        )
          continue;
        const approved = item.activity.approvers?.some(
          (login) => login.toLowerCase() === this.viewer.toLowerCase(),
        );
        // Closed at least seven days ago. An open PR has no closure time, and
        // `now + 7 days` is never in the past, so it is never old enough.
        const oldEnough = this.now() >= (tracked.closed_at_ms ?? this.now()) + 7 * day;
        // Archive a closed PR with nothing unread, no follow-ups and no active
        // restore, once the viewer approved it or a week has passed. I.e. a PR
        // merged 3 days ago archives now if the viewer approved it, otherwise on day 7.
        const archive =
          tracked.state !== "OPEN" &&
          !item.unread &&
          item.followUpCount === 0 &&
          item.personal.restoredUntil <= this.now() &&
          Boolean(approved || oldEnough);
        // Keep the first archive time; clear it when the PR no longer qualifies.
        this.db
          .query("UPDATE inbox_tracked_prs SET auto_archived_at_ms=? WHERE id=?")
          .run(archive ? (tracked.auto_archived_at_ms ?? this.now()) : null, id);
      }
      this.db
        .query(`DELETE FROM inbox_queue_prs
        WHERE queue_id=(SELECT id FROM inbox_queues WHERE queue_view=?)
          AND pr_id IN (SELECT id FROM inbox_tracked_prs WHERE auto_archived_at_ms IS NOT NULL)`)
        .run(tab);
    })();
  }

  private tracked(id: string) {
    return this.db.query<TrackedPR, [string]>("SELECT * FROM inbox_tracked_prs WHERE id=?").get(id);
  }

  private stored(id: string) {
    return this.db.query<StoredPR, [string]>("SELECT * FROM prs WHERE id=?").get(id);
  }

  /** Refresh summary fields without replacing the independently cached activity. */
  private saveSummary(pr: PullRequestSummary) {
    this.activities.summary(pr);
  }

  /** The personal choices the browser sees. */
  private personal(id: string): PersonalState {
    return personalState(this.storedPersonal(id));
  }

  /** Missing personal state means no archive, restore window, or snooze. */
  private storedPersonal(id: string): Personal {
    const saved = this.db
      .query<StoredPersonal, [string]>(
        "SELECT archived_at_ms, restored_until_ms, snooze_until_ms FROM pr_user_state WHERE id=?",
      )
      .get(id);
    return {
      archivedAt: saved?.archived_at_ms ?? null,
      restoredUntil: saved?.restored_until_ms ?? 0,
      snoozeUntil: saved?.snooze_until_ms ?? 0,
    };
  }

  /** Persist personal choices independently of GitHub snapshots and tab membership. */
  private savePersonal(id: string, state: Personal) {
    this.db
      .query(`INSERT INTO pr_user_state (id, archived_at_ms, restored_until_ms, snooze_until_ms) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET archived_at_ms=excluded.archived_at_ms, restored_until_ms=excluded.restored_until_ms, snooze_until_ms=excluded.snooze_until_ms`)
      .run(id, state.archivedAt, state.restoredUntil, state.snoozeUntil);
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

/** One PR shares personal state across both tabs and repository-name casing. */
function prId(pr: PullRequestSummary) {
  return prAlias(pr.repository.nameWithOwner, pr.number);
}
