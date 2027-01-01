import { notifyDiscussion, readDiscussion, subscribeDiscussion } from "../reviews/reviewThreads";
import { hunkApprovals } from "../reviews/logicalHunks";
import {
  queryReviewByAlias,
  queryReviewById,
  queryReviewPr,
  type StoredReview,
} from "../stores/reviewStore";
import { identifyPatchHunks, identifyMetadata, matchesHunk } from "../../shared/diffs/hunkIdentity";
import {
  findImportGroups,
  importSourceMayHelp,
  type ImportGroup,
} from "../../shared/diffs/importGroups";
import { reviewableUnits } from "../../shared/reviews/logicalHunks";
import { forEachLimited } from "../daemon/commands";
import type { WorkingCopies } from "../workingCopies/workingCopies";
import { storeSessionCommit } from "../reviews/reviews";
import type { ReviewId } from "../../shared/reviews/reviews";
import { acceptSnapshot, readSnapshot } from "./reviewSnapshots";
import { deleteUnreferencedSnapshots } from "../stores/reviewSnapshotStore";
import type { Storage } from "../database/storage";
import type { LocalSnapshot } from "../../shared/workingCopies/workingCopies";
import type { ReviewThread } from "../../shared/reviews/reviewThreads";
import {
  commentHunks,
  needsSessionMatch,
  sessionThread,
  type CommentHunks,
} from "../../shared/reviews/commentHunks";
import {
  sessionCutoff,
  type AgentSession,
  type SessionSummary,
} from "../../shared/agentSessions/agentSessions";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import {
  deleteSessionsBefore,
  insertSession,
  queryActiveSessions,
  queryOpenSessionIds,
  queryResumableSessions,
  querySession,
  updateSessionAcknowledged,
  updateSessionFinished,
  updateSessionSnapshot,
  type AgentSessionRow,
} from "../stores/agentSessionStore";

/** Keep unreferenced snapshots for a day before pruning them. */
const snapshotGraceMs = 86400_000;

/**
 * Agent sessions: a coding agent attached to one review's discussion.
 *
 * A session keeps only what is its own: the code snapshot it shows, which review it belongs to, and
 * how far the agent has acknowledged the reader's feedback. Threads live in the review's discussion,
 * where `reviewThreadActions.ts` changes them for the browser and the agent alike. The review records
 * the discussion version at the reader's last change, and the session's `humanChangeVersion` is that
 * version.
 */
export class AgentSessions {
  private listeners = new Set<() => void>();
  private latestPatch?: { id: string; hunks: Promise<CommentHunks> };

  /** Discussion changes wake waiting agents and session streams. */
  constructor(private storage: Storage) {
    subscribeDiscussion(storage, () => this.wake());
  }

  /**
   * Summarize saved sessions without sending patches or thread bodies to the dashboard.
   *
   * Read one snapshot at a time so large reviews don't all occupy memory together.
   * Match approvals against the captured patch, since a review also retains old hunks.
   */
  async dashboard(workingCopies: WorkingCopies) {
    const db = this.storage.db;
    const summaries = [];
    const registered = new Set((await workingCopies.list()).map((copy) => copy.id));
    for (const row of queryActiveSessions(db, sessionCutoff())) {
      // Removing a working copy keeps its history, but the reader can no longer refresh it.
      if (!registered.has(row.working_copy_id)) continue;
      const snapshot = readSnapshot(db, row.snapshot_id);
      const reviewable = await dashboardHunks(snapshot, workingCopies);
      // For a single commit, Biff saves approvals on the change and discussion on the session.
      const alias = reviewAlias({
        workingCopy: row.working_copy_id,
        id: snapshot.reviewKey || snapshot.selected.change_id,
      });
      const review = queryReviewByAlias(db, alias);
      const approved = review ? await hunkApprovals(this.storage, review.id) : [];
      const discussion = await readDiscussion(this.storage, sessionAlias(row));
      const reads = new Set(discussion.commentReads);
      const unread = discussion.threads
        .filter((thread) => thread.kind === "biff" && !thread.discarded)
        .flatMap((thread) => thread.messages)
        .filter((message) => message.author === "agent" && !reads.has(`local:${message.id}`));

      summaries.push({
        id: row.id,
        name: snapshot.workingCopy.name,
        title:
          snapshot.bookmark ||
          snapshot.selected.description.split("\n")[0] ||
          snapshot.selected.change_id,
        updatedAt: row.updated_at,
        unread: unread.length,
        total: reviewable.length,
        reviewed: reviewable.filter((hunk) => approved.some((record) => matchesHunk(record, hunk)))
          .length,
      });
    }
    return summaries;
  }

  /**
   * The sessions that an agent host, such as the OpenCode plugin after a restart, may resume.
   *
   * That's each session updated recently, unless it finished and the agent has handled all its
   * feedback. A conversation can review a working copy outside its own directory, so the list covers
   * every working copy, and each host picks out its own conversations.
   */
  list(): SessionSummary[] {
    return queryResumableSessions(this.storage.db, sessionCutoff()).map((row) => ({
      id: row.id,
      agentSession: row.agent_session,
    }));
  }

  /**
   * Resume this conversation's unfinished session on the same review, or start a new one.
   *
   * A new session has acknowledged nothing, so the agent receives comments the reader left before it started.
   *
   * Pass `prAlias` to attach the agent to a PR's review. The snapshot can name a different review;
   * see `sessionReview`. Without `prAlias`, the session shares the snapshot's review.
   */
  async start(
    snapshot: LocalSnapshot,
    agentSession: string,
    prAlias?: string,
  ): Promise<AgentSession> {
    const db = this.storage.db;
    const workingCopy = snapshot.workingCopy.id;
    // Look up the PR's review and attach the session together so a merge can't invalidate the ID.
    const { id, created } = await this.storage.serialize("review", async () =>
      db.transaction(() => {
        const review = prAlias ? queryReviewByAlias(db, prAlias) : undefined;
        if (prAlias && !review) throw new Error("Review not found. Refresh before attaching.");
        // Someone can reopen a PR, but Biff never reopens its review, and a refresh would leave it.
        if (review?.closed) throw new Error("Biff ended this PR's review when the PR closed.");
        deleteSessionsBefore(db, sessionCutoff());
        deleteUnreferencedSnapshots(db, new Date(Date.now() - snapshotGraceMs).toISOString());
        const openIds = agentSession ? queryOpenSessionIds(db, workingCopy, agentSession) : [];
        for (const openId of openIds) {
          const session = this.row(openId);
          // Compare review IDs for a PR, because the session's snapshot can name a different review.
          const same = review
            ? session.review_id === review.id
            : sameReview(readSnapshot(db, session.snapshot_id), snapshot);
          if (same) return { id: openId, created: false };
        }

        const id = crypto.randomUUID();
        const accepted = acceptSnapshot(db, snapshot);
        insertSession(
          db,
          id,
          workingCopy,
          agentSession,
          accepted.snapshotId!,
          this.sessionReview(accepted, review),
          new Date().toISOString(),
        );
        return { id, created: true };
      })(),
    );
    // A new OpenCode session enables Send to agent on open PR pages. Resuming changes nothing.
    if (created) notifyDiscussion(this.storage);
    return this.get(id);
  }

  /**
   * The session with its review's current threads, or the threads it finished with.
   *
   * Agents receive Biff threads only, not pending reviews or imported GitHub threads.
   */
  async get(id: string): Promise<AgentSession> {
    const row = this.row(id);
    const session = {
      id,
      agentSession: row.agent_session,
      snapshot: readSnapshot(this.storage.db, row.snapshot_id),
      reviewId: row.review_id,
      pr: queryReviewPr(this.storage.db, row.review_id),
      acknowledged: row.acknowledged,
      updatedAt: row.updated_at,
      finished: Boolean(row.finished),
    };
    if (row.finished_threads !== null)
      return {
        ...session,
        humanChangeVersion: row.finished_human_change_version,
        threads: JSON.parse(row.finished_threads) as ReviewThread[],
      };
    const discussion = await readDiscussion(this.storage, sessionAlias(row));
    const threads = discussion.threads.filter(
      (thread) => thread.kind === "biff" && !thread.discarded,
    );
    const snapshot = session.snapshot;
    // Every discussion update wakes waiting agents. Hash the latest patch once for all of them.
    let diff: CommentHunks | undefined;
    if (needsSessionMatch(threads, snapshot)) {
      if (this.latestPatch?.id !== row.snapshot_id)
        this.latestPatch = { id: row.snapshot_id, hunks: commentHunks(snapshot.patch) };
      diff = await this.latestPatch.hunks;
    }
    return {
      ...session,
      humanChangeVersion: discussion.humanChangeVersion,
      threads: threads.map((thread) => sessionThread(thread, snapshot, diff)),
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
   * When `signal` aborts, such as when the daemon stops, it answers at once with the session it
   * last read, as it does at the deadline. Waiting never acknowledges feedback; only `acknowledge` does.
   */
  async wait(
    id: string,
    ready: (session: AgentSession) => boolean,
    signal: AbortSignal,
  ): Promise<AgentSession> {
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
        const session = await this.get(id);
        if (session.finished || ready(session) || Date.now() >= deadline || signal.aborted)
          return session;
        await changed;
        // Answer without reading again, because a stopping daemon may be closing the database.
        if (signal.aborted) return session;
      } finally {
        clearTimeout(timer);
        this.listeners.delete(wake);
        signal.removeEventListener("abort", wake);
      }
    }
  }

  /** Record that the agent has handled the reader's changes up to `version`. */
  async acknowledge(id: string, version: number): Promise<AgentSession> {
    const session = await this.get(id);
    if (version > session.humanChangeVersion) throw new Error("Cannot acknowledge unseen feedback");
    updateSessionAcknowledged(this.storage.db, id, version, new Date().toISOString());
    this.wake();
    return this.get(id);
  }

  /** Close the session; it keeps the threads it finished with and accepts no more agent replies. */
  async finish(id: string): Promise<AgentSession> {
    const session = await this.get(id);
    if (session.finished) return session;
    updateSessionFinished(
      this.storage.db,
      id,
      session.threads,
      session.humanChangeVersion,
      new Date().toISOString(),
    );
    // Wake this session's waiting agent. Also update open pages, so a PR page offers Ask AI again.
    notifyDiscussion(this.storage);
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
    load: (previous: LocalSnapshot) => Promise<LocalSnapshot>,
  ): Promise<AgentSession> {
    const previous = await this.get(id);
    if (previous.finished) throw new Error("Review is finished. Start a new review.");
    const snapshot = await load(previous.snapshot);
    if (snapshot.workingCopy.id !== previous.snapshot.workingCopy.id)
      throw new Error("Snapshot belongs to another working copy.");

    const db = this.storage.db;
    await this.storage.serialize("review", async () =>
      db.transaction(() => {
        // Read the session again because Biff may have merged its review while we captured the snapshot.
        const row = this.row(id);
        const current = queryReviewById(db, row.review_id);
        if (!current) throw new Error("The session's review no longer exists.");
        const accepted = acceptSnapshot(db, snapshot);
        const reviewId = this.sessionReview(accepted, current);
        const saved = updateSessionSnapshot(
          db,
          id,
          accepted.snapshotId!,
          reviewId,
          new Date().toISOString(),
        );
        if (!saved) throw new Error("Review is finished. Start a new review.");
      })(),
    );
    // The session may have moved to another review. Update open pages, because `agentAttached` can
    // change for both reviews.
    notifyDiscussion(this.storage);
    return this.get(id);
  }

  /**
   * The review whose discussion a session shares.
   *
   * `current` is the PR's review when an agent attaches, or the session's review on a refresh. It is
   * undefined when a session starts without a PR.
   */
  private sessionReview(snapshot: LocalSnapshot, current?: StoredReview): ReviewId {
    // A session on an open PR's bookmark keeps the PR's review. The snapshot can name a different
    // review, because Biff links a PR to at most one working copy, and the agent may work in a second
    // one. Without a bookmark, the snapshot can be unrelated new work, so the session follows it.
    const onPullRequest = snapshot.bookmark && current?.pr && !current.closed;
    // Linking a PR keeps the bookmark review's ID, so the snapshot's ID stays valid.
    if (snapshot.identity && !onPullRequest) return snapshot.identity.id as ReviewId;
    // A single commit has no review, so its session keeps one of its own. A PR session records its
    // commit too, so comments on that commit pass `requireReviewSnapshot`.
    return storeSessionCommit(
      this.storage.db,
      snapshot.workingCopy.id,
      snapshot.selected.commit_id,
      current,
    );
  }

  /** Session IDs are opaque keys and must already exist. */
  private row(id: string): AgentSessionRow {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid review ID");
    const row = querySession(this.storage.db, id);
    if (!row) throw new Error("Review session not found");
    return row;
  }

  /** Wake waiting agents and session streams after a change they may care about. */
  private wake(): void {
    for (const wake of this.listeners) wake();
  }
}

/** A patch can start midway through an import. Read those files with the same concurrency limit as PR classification. */
async function dashboardHunks(snapshot: LocalSnapshot, workingCopies: WorkingCopies) {
  const { files, hunks } = await identifyPatchHunks(snapshot.patch);
  const groups: ImportGroup[][] = [];
  await forEachLimited(files, 3, async (file, index) => {
    // A stale Git working tree may no longer serve this snapshot. The viewer also falls back to patch context.
    const contents = importSourceMayHelp(file)
      ? await workingCopies
          .contents(
            snapshot.workingCopy.id,
            snapshot.selected.commit_id,
            file.name,
            snapshot.changes === "all" ? snapshot.base?.commit_id : undefined,
          )
          .catch(() => undefined)
      : undefined;
    groups[index] = findImportGroups(file, contents);
  });
  return reviewableUnits(hunks, groups, await identifyMetadata(files, snapshot.selected.commit_id));
}

/** The alias of a session's review, which every local review answers to, such as `jj/<workingCopy>/<review>`. */
function sessionAlias(row: AgentSessionRow): string {
  return reviewAlias({ workingCopy: row.working_copy_id, id: row.review_id });
}

/** Conversations outlive PRs; a new bookmark, or a new review of a reused bookmark, needs a new session. */
function sameReview(previous: LocalSnapshot, current: LocalSnapshot): boolean {
  if (previous.identity || current.identity) return previous.identity?.id === current.identity?.id;
  // Explicit revisions and older snapshots may not have a durable review identity.
  return (
    previous.bookmark === current.bookmark &&
    (previous.reviewKey ?? previous.selected.change_id) ===
      (current.reviewKey ?? current.selected.change_id)
  );
}
