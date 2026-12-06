import { readDiscussion, subscribeDiscussion } from "../discussions/discussionThreads";
import type { Database } from "bun:sqlite";
import { commitReview } from "../reviews/reviews";
import type { ReviewId } from "../../shared/types";
import { acceptSnapshot, readSnapshot } from "../reviews/reviewSnapshots";
import type { Storage } from "../database/storage";
import type { LocalReview } from "../../shared/types";
import type { ReviewThread } from "../../shared/discussions/discussion";
import type { ReviewSession } from "../../shared/reviewSession";
import { reviewAlias } from "../../shared/reviewAlias";

/** Sessions without activity for this long are pruned when another session starts. */
const sessionExpiryMs = 7 * 86400_000;

interface SessionRow {
  id: string;
  workspace_id: string;
  agent_session: string;
  snapshot_id: string;
  review_id: ReviewId;
  acknowledged: number;
  updated_at: string;
  finished: number;
  /** The threads as the session finished, so later comments on the review don't change an ended conversation. */
  finished_threads: string | null;
  /** The review's `human_sequence` as the session finished; unused while it is open. */
  finished_human_sequence: number;
}

/**
 * Agent sessions: a coding agent attached to one review's discussion.
 *
 * A session keeps only what is its own: the code snapshot it shows, which review it belongs to, and
 * how far the agent has acknowledged the reader's feedback. Threads live in the review's discussion,
 * where `discussionActions.ts` changes them for the browser and the agent alike. The review stamps
 * every human change with its discussion version, so the session's `humanSequence` is the review's
 * last stamp.
 */
export class AgentSessions {
  private listeners = new Set<() => void>();

  /** Discussion changes wake waiting agents and session streams. */
  constructor(private storage: Storage) {
    subscribeDiscussion(storage, () => this.wake());
  }

  /** Recover host subscriptions from saved sessions after a plugin restart. */
  async list(workspace: string): Promise<ReviewSession[]> {
    const rows = this.storage.db
      .query<{ id: string }, [string, string]>(
        `SELECT id FROM agent_sessions WHERE workspace_id=? AND updated_at>=?
        AND (finished=0 OR finished_human_sequence>acknowledged)`,
      )
      .all(workspace, new Date(Date.now() - sessionExpiryMs).toISOString());
    const sessions = await Promise.all(rows.map((row) => this.get(row.id)));
    return sessions.filter(
      (review) => !review.finished || review.humanSequence > review.acknowledged,
    );
  }

  /**
   * Resume this conversation's unfinished session on the same review, or start a new one.
   *
   * A new session has acknowledged nothing, so the agent receives comments the reader left before it started.
   */
  async start(snapshot: LocalReview, agentSession: string): Promise<ReviewSession> {
    return this.storage.serialize(`agent_workspace:${snapshot.workspace.id}`, async () => {
      const db = this.storage.db;
      db.query("DELETE FROM agent_sessions WHERE updated_at<?").run(
        new Date(Date.now() - sessionExpiryMs).toISOString(),
      );
      const rows = db
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM agent_sessions WHERE workspace_id=? AND agent_session=? AND finished=0",
        )
        .all(snapshot.workspace.id, agentSession);
      for (const row of rows) {
        const review = await this.get(row.id);
        if (agentSession && sameReview(review.snapshot, snapshot)) return review;
      }

      const id = crypto.randomUUID();
      const accepted = acceptSnapshot(db, snapshot);
      db.query(`INSERT INTO agent_sessions (id,workspace_id,agent_session,snapshot_id,review_id,
        acknowledged,updated_at,finished,finished_human_sequence) VALUES (?,?,?,?,?,0,?,0,0)`).run(
        id,
        snapshot.workspace.id,
        agentSession,
        accepted.snapshotId!,
        await this.sessionReview(accepted),
        new Date().toISOString(),
      );
      return this.get(id);
    });
  }

  /**
   * The session with its review's current threads, or the threads it finished with.
   *
   * Agents receive local threads only, not review drafts or imported GitHub threads.
   */
  async get(id: string): Promise<ReviewSession> {
    const row = this.row(id);
    const session = {
      version: 1 as const,
      id,
      agentSession: row.agent_session,
      snapshot: readSnapshot(this.storage.db, row.snapshot_id),
      reviewId: row.review_id,
      acknowledged: row.acknowledged,
      updatedAt: row.updated_at,
      finished: Boolean(row.finished),
    };
    if (row.finished_threads !== null)
      return {
        ...session,
        humanSequence: row.finished_human_sequence,
        threads: JSON.parse(row.finished_threads) as ReviewThread[],
      };
    const discussion = await readDiscussion(this.storage, sessionAlias(row));
    return {
      ...session,
      humanSequence: discussion.humanSequence,
      threads: discussion.threads.filter((thread) => !thread.kind && !thread.discarded),
    };
  }

  /** The alias of an unfinished session's review, which agent commands change threads through. */
  openAlias(id: string): string {
    const row = this.row(id);
    if (row.finished) throw new Error("Review is finished. Start a new review.");
    return sessionAlias(row);
  }

  /**
   * Wait until `ready` holds or the session finishes, answering within about 25 seconds regardless.
   *
   * Waiting never acknowledges feedback; only `acknowledge` does.
   */
  async wait(
    id: string,
    ready: (review: ReviewSession) => boolean,
    signal: AbortSignal,
  ): Promise<ReviewSession> {
    const deadline = Date.now() + 25_000;
    while (true) {
      // Subscribe before reading to close the read/subscribe lost-wakeup window.
      let wake!: () => void;
      const changed = new Promise<void>((resolve) => {
        wake = resolve;
      });
      this.listeners.add(wake);
      const timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
      signal.addEventListener("abort", wake, { once: true });
      try {
        signal.throwIfAborted();
        const review = await this.get(id);
        if (review.finished || ready(review) || Date.now() >= deadline) return review;
        await changed;
      } finally {
        clearTimeout(timer);
        this.listeners.delete(wake);
        signal.removeEventListener("abort", wake);
      }
    }
  }

  /** Record that the agent has handled the reader's changes up to `sequence`. */
  async acknowledge(id: string, sequence: number): Promise<ReviewSession> {
    const review = await this.get(id);
    if (sequence > review.humanSequence) throw new Error("Cannot acknowledge unseen feedback");
    this.storage.db
      .query("UPDATE agent_sessions SET acknowledged=max(acknowledged,?),updated_at=? WHERE id=?")
      .run(sequence, new Date().toISOString(), id);
    this.wake();
    return this.get(id);
  }

  /** Close the session; it keeps the threads it finished with and accepts no more agent replies. */
  async finish(id: string): Promise<ReviewSession> {
    const review = await this.get(id);
    if (review.finished) return review;
    this.storage.db
      .query(`UPDATE agent_sessions SET finished=1,finished_threads=?,finished_human_sequence=?,updated_at=?
        WHERE id=? AND finished=0`)
      .run(JSON.stringify(review.threads), review.humanSequence, new Date().toISOString(), id);
    this.wake();
    return this.get(id);
  }

  /**
   * Show a new capture of the working copy. Captures run outside any queue, so the last to finish wins.
   *
   * A capture can belong to a different review, such as after its PR closed. The agent has seen none
   * of that review's feedback, so its acknowledgement starts again at 0.
   */
  async refresh(
    id: string,
    load: (previous: LocalReview) => Promise<LocalReview>,
  ): Promise<ReviewSession> {
    const previous = await this.get(id);
    if (previous.finished) throw new Error("Review is finished. Start a new review.");
    const snapshot = await load(previous.snapshot);
    if (snapshot.workspace.id !== previous.snapshot.workspace.id)
      throw new Error("Snapshot belongs to another workspace.");

    const accepted = acceptSnapshot(this.storage.db, snapshot);
    const reviewId = await this.sessionReview(accepted, previous.reviewId);
    const saved = this.storage.db
      .query(`UPDATE agent_sessions SET snapshot_id=?,review_id=?,
        acknowledged=CASE WHEN review_id=? THEN acknowledged ELSE 0 END,updated_at=? WHERE id=? AND finished=0`)
      .run(accepted.snapshotId!, reviewId, reviewId, new Date().toISOString(), id);
    if (!saved.changes) throw new Error("Review is finished. Start a new review.");
    this.wake();
    return this.get(id);
  }

  /**
   * The review whose discussion a session shares.
   *
   * A snapshot of a bookmark names its review. A single commit has none, so its session keeps a
   * review of its own, which `current` names after the first capture.
   */
  private async sessionReview(snapshot: LocalReview, current?: ReviewId): Promise<ReviewId> {
    // Linking a PR keeps the bookmark review's ID, so the snapshot's ID stays valid.
    if (snapshot.identity) return snapshot.identity.id as ReviewId;
    return commitReview(this.storage, snapshot.workspace.id, snapshot.selected.commit_id, current);
  }

  /** Session IDs are opaque keys and must already exist. */
  private row(id: string): SessionRow {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid review ID");
    const row = this.storage.db
      .query<SessionRow, [string]>("SELECT * FROM agent_sessions WHERE id=?")
      .get(id);
    if (!row) throw new Error("Review session not found");
    return row;
  }

  /** Wake waiting agents and session streams after a change they may care about. */
  private wake(): void {
    for (const wake of this.listeners) wake();
  }
}

/** Move `from`'s agent sessions to `to` when two reviews merge. */
export function moveAgentSessions(db: Database, from: ReviewId, to: ReviewId): void {
  db.query("UPDATE agent_sessions SET review_id=? WHERE review_id=?").run(to, from);
}

/** The alias of a session's review, which every local review answers to, such as `jj/<workspace>/<review>`. */
function sessionAlias(row: SessionRow): string {
  return reviewAlias({ workspace: row.workspace_id, id: row.review_id });
}

/** Conversations outlive PRs; a new bookmark, or a new review of a reused bookmark, needs a new session. */
function sameReview(previous: LocalReview, current: LocalReview): boolean {
  if (previous.identity || current.identity) return previous.identity?.id === current.identity?.id;
  // Explicit revisions and older snapshots may not have a durable review identity.
  return (
    previous.bookmark === current.bookmark &&
    (previous.progressScope ?? previous.selected.change_id) ===
      (current.progressScope ?? current.selected.change_id)
  );
}
