import type {
  CachedRead,
  Conversation,
  PullRequest,
  PullRequestStatus,
  PullRequestSync,
} from "../shared/types";
import type { GitHub } from "./github";
import type { Storage } from "./storage";
import type { ThreadSync } from "./threadSync";
import { PrActivity } from "./prActivity";
import { viewerReviewStatus } from "../shared/pullRequestStatus";
import { registerReviewChanges, observeReviewChanges, reviewChangesStatus } from "./reviewChanges";
import { autoReadComments } from "./reviewStore";
import { conversationActivity } from "../shared/commentActivity";
import { reconcileFollowUpThreads } from "./followUps";
import { invalidateSinceReview } from "./sinceReview";
import { findReview } from "./reviewStore";
import { prAlias } from "../shared/reviewAlias";
import { notifyDiscussion } from "./discussionThreads";

/** Each cached PR read and the type it serves. */
export interface CachedPrReads {
  metadata: PullRequest;
  status: PullRequestStatus;
  conversation: Conversation;
}
type Resource = keyof CachedPrReads;
type Snapshot = CachedPrReads[Resource];
interface Row {
  metadata_json: string | null;
  metadata_refreshed_at_ms: number | null;
  status_refreshed_at_ms: number | null;
  conversation_refreshed_at_ms: number | null;
  status_viewer: string | null;
  conversation_viewer: string | null;
  refresh_attempted_at_ms: number | null;
  refresh_error: string | null;
}
const interval = 120_000;

/** Serve saved PR projections immediately; one background refresh owns each PR's remote reads. */
export class PullRequestReads {
  private pending = new Map<string, Promise<void>>();
  private failures = new Map<string, { error: string; at: number }>();

  constructor(
    private storage: Storage,
    private github: Pick<GitHub, "viewerLogin" | "pullRequest" | "status" | "fetchConversation"> & {
      threadSync: Pick<ThreadSync, "refresh">;
    },
    private now: () => number = Date.now,
  ) {}

  /** Read only committed SQLite state; an uncached resource is explicitly pending, never empty. */
  async read<R extends Resource>(
    repo: string,
    number: string,
    resource: R,
    force = false,
  ): Promise<CachedRead<CachedPrReads[R]>> {
    const viewer = await this.github.viewerLogin();
    const alias = prAlias(repo, number);
    const row = this.storage.db.query<Row, [string]>("SELECT * FROM prs WHERE id=?").get(alias);
    const activities = new PrActivity(this.storage.db);
    const failure = this.failures.get(alias);
    const sameViewer =
      (resource === "status" ? row?.status_viewer : row?.conversation_viewer)?.toLowerCase() ===
      viewer.toLowerCase();
    const updatedAt =
      resource === "metadata"
        ? row?.metadata_refreshed_at_ms
        : sameViewer
          ? row?.[`${resource}_refreshed_at_ms`]
          : undefined;
    let data: Snapshot | undefined;
    if (resource === "metadata" && row?.metadata_json)
      data = JSON.parse(row.metadata_json) as PullRequest;
    if (resource === "status" && sameViewer) {
      const status = activities.status(alias, viewer);
      if (status)
        data = {
          ...status,
          ...viewerReviewStatus(status, viewer),
          ...reviewChangesStatus(this.storage.db, alias, viewer),
        };
    }
    if (resource === "conversation" && row?.conversation_refreshed_at_ms)
      data = activities.readConversation(this.storage, alias, viewer, sameViewer);
    const due = updatedAt === undefined || updatedAt === null || this.now() - updatedAt >= interval;
    const error = row?.refresh_error ?? failure?.error;
    const coolingDown =
      error && this.now() - (row?.refresh_attempted_at_ms ?? failure?.at ?? 0) < interval;
    if (force || (due && !coolingDown)) this.refresh(repo, number);
    const sync: PullRequestSync = {
      updatedAt: updatedAt ?? null,
      refreshing: this.pending.has(alias),
      ...(error ? { error } : {}),
    };
    // The branches above choose the snapshot by `resource`, which TypeScript cannot follow through `R`.
    return { ...(data ? { data: data as CachedPrReads[R] } : {}), sync };
  }

  /** Coalesce tabs and retry requests; the next local poll sees the committed result. */
  refresh(repo: string, number: string): Promise<void> {
    const alias = prAlias(repo, number);
    const existing = this.pending.get(alias);
    if (existing) return existing;
    const task = this.storage
      .serialize(`github-read:${alias}`, () => this.fetch(repo, number))
      .catch((cause) => {
        // An invalid URL need not allocate a fake PR merely to show its first-load failure.
        const error = cause instanceof Error ? cause.message : String(cause);
        this.storage.db
          .query("UPDATE prs SET refresh_error=?,refresh_attempted_at_ms=? WHERE id=?")
          .run(error, this.now(), alias);
        this.failures.set(alias, { error, at: this.now() });
        if (this.failures.size > 128) this.failures.delete(this.failures.keys().next().value!);
      })
      .finally(() => this.pending.delete(alias));
    this.pending.set(alias, task);
    return task;
  }

  /** Finish admitted remote work before tests or shutdown close the database. */
  async drain(): Promise<void> {
    await Promise.all(this.pending.values());
  }

  /**
   * Save each resource GitHub returned in its own transaction, so one failure can't withhold another.
   *
   * A failed status request must not withhold a successful overview; a failed discussion page must
   * never turn the last complete conversation into an empty or partially fetched conversation. The
   * conversation import keeps rows Biff changed after the fetch started; see `PrActivity.conversation`.
   */
  private async fetch(repo: string, number: string): Promise<void> {
    const alias = prAlias(repo, number);
    const activities = new PrActivity(this.storage.db);
    const db = this.storage.db;
    const startedAt = Date.now();
    const viewer = await this.github.viewerLogin();
    const [metadata, status, discussion] = await Promise.allSettled([
      this.github.pullRequest(repo, number),
      this.github.status(repo, number),
      this.github.fetchConversation(repo, number),
    ]);
    const saved = await this.storage.serialize("review", async () => {
      const now = this.now();
      if (metadata.status === "fulfilled")
        db.transaction(() => {
          activities.metadata(repo, metadata.value, now);
          if (metadata.value.state === "closed")
            db.query("UPDATE pr_user_state SET waiting_on_author=0 WHERE id=?").run(alias);
        })();
      // An invalid URL need not allocate a fake PR; the overview is what first saves the PR.
      if (!db.query("SELECT id FROM prs WHERE id=?").get(alias)) return false;
      if (status.status === "fulfilled")
        db.transaction(() => activities.saveStatus(alias, status.value, viewer, now))();
      if (discussion.status === "fulfilled")
        db.transaction(() => {
          // A partial import leaves the inbox's copy stale, so its next refresh reads every page.
          if (!activities.conversation(alias, discussion.value, startedAt))
            db.query("UPDATE prs SET conversation_pr_updated_at=NULL WHERE id=?").run(alias);
          db.query(
            "UPDATE prs SET conversation_refreshed_at_ms=?,conversation_viewer=? WHERE id=?",
          ).run(now, viewer, alias);
        })();
      db.transaction(() => {
        db.query("UPDATE prs SET refresh_attempted_at_ms=?,refresh_error=NULL WHERE id=?").run(
          now,
          alias,
        );
        registerReviewChanges(db, alias, viewer);
        observeReviewChanges(db, alias, viewer);
        const review = findReview(db, alias);
        if (review) invalidateSinceReview(db, review.id, viewer);
      })();
      return true;
    });
    this.failures.delete(alias);
    if (saved && discussion.status === "fulfilled") {
      if (discussion.value.inline.length) {
        // The import may have published local messages and added GitHub threads that need attachments.
        notifyDiscussion(this.storage);
        await this.github.threadSync.refresh(repo, number);
      }
      await autoReadComments(this.storage, alias, conversationActivity(discussion.value));
      const review = findReview(db, alias);
      if (review)
        await reconcileFollowUpThreads(
          this.storage,
          review.id,
          discussion.value.inline.map((comment) => comment.id),
          startedAt,
        );
    }
    for (const result of [metadata, status, discussion])
      if (result.status === "rejected") throw result.reason;
  }
}
