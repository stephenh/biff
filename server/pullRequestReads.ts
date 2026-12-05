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

/** Each cached PR projection and the snapshot type it serves. */
export interface CachedSnapshots {
  metadata: PullRequest;
  status: PullRequestStatus;
  conversation: Conversation;
}
type Resource = keyof CachedSnapshots;
type Snapshot = CachedSnapshots[Resource];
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
  ): Promise<CachedRead<CachedSnapshots[R]>> {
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
      const status = activities.status(alias);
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
    return { ...(data ? { data: data as CachedSnapshots[R] } : {}), sync };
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
   * Commit complete resources independently, without replacing an acknowledgment made during the read.
   *
   * A failed status request must not withhold a successful overview; a failed discussion page must
   * never turn the last complete conversation into an empty or partially fetched conversation.
   */
  private async fetch(repo: string, number: string): Promise<void> {
    const alias = prAlias(repo, number);
    const activities = new PrActivity(this.storage.db);
    const version = activities.version(alias);
    const viewer = await this.github.viewerLogin();
    const [metadata, status, discussion] = await Promise.allSettled([
      this.github.pullRequest(repo, number),
      this.github.status(repo, number),
      this.github.fetchConversation(repo, number),
    ]);
    const saved = await this.storage.serialize("review", async () =>
      this.storage.db.transaction(() => {
        // A comment, edit or resolution acknowledged during the fetch is newer than what GitHub sent.
        if (activities.version(alias) !== version) return false;
        const now = this.now();
        if (metadata.status === "fulfilled") {
          activities.metadata(repo, metadata.value, now);
          if (status.status === "fulfilled") {
            activities.save(alias, {
              ...status.value,
              head: metadata.value.head.sha,
              headAuthor: activities.status(alias)?.headAuthor ?? "",
              events: [],
              reuseDiscussion: true,
            });
            this.storage.db
              .query("UPDATE prs SET status_refreshed_at_ms=?,status_viewer=? WHERE id=?")
              .run(now, viewer, alias);
          }
        }
        if (!this.storage.db.query("SELECT id FROM prs WHERE id=?").get(alias)) return false;
        if (discussion.status === "fulfilled") {
          activities.conversation(alias, discussion.value);
          this.storage.db
            .query("UPDATE prs SET conversation_refreshed_at_ms=?,conversation_viewer=? WHERE id=?")
            .run(now, viewer, alias);
        }
        this.storage.db
          .query("UPDATE prs SET refresh_attempted_at_ms=?,refresh_error=NULL WHERE id=?")
          .run(now, alias);
        registerReviewChanges(this.storage.db, alias, viewer);
        observeReviewChanges(this.storage.db, alias, viewer);
        if (metadata.status === "fulfilled" && metadata.value.state === "closed") {
          this.storage.db
            .query("UPDATE pr_user_state SET waiting_on_author=0 WHERE id=?")
            .run(alias);
        }
        const review = findReview(this.storage.db, alias);
        if (review) invalidateSinceReview(this.storage.db, review.id, viewer);
        return true;
      })(),
    );
    this.failures.delete(alias);
    if (saved && discussion.status === "fulfilled") {
      if (discussion.value.inline.length) {
        // The import may have published local messages and added GitHub threads that need attachments.
        notifyDiscussion(this.storage);
        await this.github.threadSync.refresh(repo, number);
      }
      await autoReadComments(this.storage, alias, conversationActivity(discussion.value));
      const review = findReview(this.storage.db, alias);
      if (review)
        await reconcileFollowUpThreads(
          this.storage,
          review.id,
          discussion.value.inline.map((comment) => comment.id),
        );
    }
    for (const result of [metadata, status, discussion])
      if (result.status === "rejected") throw result.reason;
  }
}
