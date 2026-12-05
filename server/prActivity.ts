import type { Database } from "bun:sqlite";
import { findOrCreateReviewInTransaction } from "./reviewStore";
import type { PullEvent, PullTimeline } from "../shared/inbox";
import type {
  CommentAttachment,
  Conversation,
  DiscussionComment,
  PullRequest,
  PullRequestSummary,
} from "../shared/types";
import { commentReadsByAlias } from "./reviewStore";
import { findReview } from "./reviewStore";
import type { Storage } from "./storage";
import { prAlias } from "../shared/reviewAlias";
import { publicationMarkerIds, withoutPublicationMarker } from "./github";
import { createGitHubThread } from "./discussionThreads";

export interface ActivitySnapshot extends PullTimeline {
  conversation?: Conversation;
  reuseDiscussion?: boolean;
  discussionVersion?: number;
  /**
   * When the fetch started reading GitHub, in epoch ms; rows Biff changed since then are newer.
   *
   * Only `conversation` and `events` use it. Without it, they import as of the save.
   */
  startedAt?: number;
}
interface StatusRow {
  head_sha: string | null;
  head_author: string | null;
  review_decision: string | null;
  checks: string | null;
}
interface MessageRow {
  github_id: number;
  github_kind: string;
  login: string;
  published_at: string;
  thread_key: string | null;
}

/** Store PR status and project inbox activity from the canonical published discussion rows. */
export class PrActivity {
  constructor(private db: Database) {}

  /** A completed remote read must not overwrite a newer acknowledged comment or review. */
  version(pr: string): number {
    return (
      this.db
        .query<{ discussion_version: number }, [string]>(
          "SELECT discussion_version FROM prs WHERE id=?",
        )
        .get(pr)?.discussion_version ?? 0
    );
  }

  /** Advance the PR's discussion version, so a remote read that started earlier cannot overwrite this change. */
  markDiscussionChanged(pr: string): void {
    this.db.query("UPDATE prs SET discussion_version=discussion_version+1 WHERE id=?").run(pr);
  }

  /** Discover a PR without replacing independently cached status or discussion. */
  summary(pr: PullRequestSummary) {
    this.db
      .query("INSERT INTO repositories (id) VALUES (?) ON CONFLICT(id) DO NOTHING")
      .run(pr.repository.nameWithOwner.toLowerCase());
    this.db
      .query(`INSERT INTO prs (id, number, title, url, repository, author, is_draft, updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET number=excluded.number, title=excluded.title, url=excluded.url, repository=excluded.repository,
        author=excluded.author, is_draft=excluded.is_draft, updated_at=excluded.updated_at, created_at=excluded.created_at`)
      .run(
        prAlias(pr.repository.nameWithOwner, pr.number),
        pr.number,
        pr.title,
        pr.url,
        pr.repository.nameWithOwner,
        pr.author.login,
        Number(pr.isDraft),
        pr.updatedAt,
        pr.createdAt ?? null,
      );
  }

  /** Store the full overview without changing discussion, receipts, or inbox ownership. */
  metadata(repo: string, pr: PullRequest, at = Date.now()): void {
    const id = prAlias(repo, pr.number);
    const saved = this.db
      .query<{ updated_at: string; created_at: string | null }, [string]>(
        "SELECT updated_at,created_at FROM prs WHERE id=?",
      )
      .get(id);
    this.summary({
      number: pr.number,
      title: pr.title,
      url: pr.html_url,
      repository: { nameWithOwner: repo },
      author: pr.user,
      isDraft: pr.draft,
      updatedAt: pr.updated_at ?? saved?.updated_at ?? new Date(at).toISOString(),
      createdAt: pr.created_at ?? saved?.created_at ?? undefined,
    });
    this.db
      .query("UPDATE prs SET metadata_json=?,metadata_refreshed_at_ms=? WHERE id=?")
      .run(JSON.stringify(pr), at, id);
  }

  /**
   * Reconstruct discussions from canonical messages, not a second copy of conversation text.
   *
   * GitHub-only coordinates supplement the message rows; current attachments and resolution
   * come from their thread so an acknowledged local action appears on the next SQLite read.
   */
  readConversation(storage: Storage, pr: string, viewer: string, permissions = true): Conversation {
    const comments: DiscussionComment[] = [];
    const inline: DiscussionComment[] = [];
    const identity = findReview(this.db, pr);
    const attachments = new Map(
      this.db
        .query<
          {
            thread_id: string;
            path: string;
            side: "LEFT" | "RIGHT";
            line: number;
            commit_id: string;
            base_commit_id: string;
            matched: number;
          },
          [string]
        >(`SELECT a.* FROM thread_attachments a
      JOIN review_threads t ON t.id=a.thread_id WHERE t.review_id=?`)
        .all(identity?.id ?? "")
        .map((row) => [
          row.thread_id,
          {
            path: row.path,
            side: row.side,
            line: row.line,
            commitId: row.commit_id,
            baseCommitId: row.base_commit_id,
            matched: Boolean(row.matched),
          } satisfies CommentAttachment,
        ]),
    );
    const rows = this.db
      .query<
        {
          github_id: number;
          github_kind: string;
          body: string;
          author: string;
          login: string | null;
          github_url: string | null;
          published_at: string | null;
          github_context: string | null;
          github_thread: string | null;
          resolved: number;
          biff_resolved: number | null;
          thread_id: string;
        },
        [string]
      >(`SELECT m.*,t.github_thread,t.resolved
      FROM review_messages m JOIN review_threads t ON t.id=m.thread_id
      WHERE m.github_pr=? AND m.github_id IS NOT NULL AND m.remote_deleted_at IS NULL AND m.body_known=1 ORDER BY m.github_id`)
      .all(pr);
    for (const row of rows) {
      const context = JSON.parse(row.github_context ?? "{}") as Partial<DiscussionComment>;
      const remoteThread =
        permissions && row.github_thread
          ? (JSON.parse(row.github_thread) as DiscussionComment["reviewThread"])
          : undefined;
      const attachment = attachments.get(row.thread_id);
      const comment: DiscussionComment = {
        ...context,
        id: row.github_id,
        body: row.author === "agent" ? `**Agent:**\n\n${row.body}` : row.body,
        user: { ...context.user, login: row.login ?? "" },
        html_url: row.github_url ?? "",
        created_at: row.published_at ?? "",
        ...(remoteThread
          ? { reviewThread: { ...remoteThread, resolved: Boolean(row.resolved) } }
          : {}),
        ...(attachment && !context.in_reply_to_id ? { biffAttachment: attachment } : {}),
        ...(row.biff_resolved === null ? {} : { biffResolved: Boolean(row.biff_resolved) }),
      };
      (row.github_kind === "issue_comment" ? comments : inline).push(comment);
    }
    const reviews = this.db
      .query<
        {
          github_id: number;
          body: string | null;
          login: string;
          state: string | null;
          submitted_at: string | null;
          commit_sha: string | null;
          url: string | null;
        },
        [string]
      >(
        "SELECT * FROM pr_reviews WHERE pr_id=? AND remote_deleted_at IS NULL AND body IS NOT NULL ORDER BY github_id",
      )
      .all(pr)
      .map((row) => ({
        id: row.github_id,
        body: row.body!,
        user: { login: row.login },
        html_url: row.url ?? "",
        ...(row.state ? { state: row.state } : {}),
        ...(row.submitted_at ? { submitted_at: row.submitted_at } : {}),
        ...(row.commit_sha ? { commit_id: row.commit_sha } : {}),
      }));
    return {
      comments,
      inline,
      reviews,
      viewer,
      commentReads: commentReadsByAlias(storage, pr),
    };
  }

  /** Save a resolution GitHub acknowledged, stamped so an import that started earlier keeps it. */
  resolution(pr: string, thread: NonNullable<DiscussionComment["reviewThread"]>): void {
    this.db
      .query(
        "UPDATE review_threads SET resolved=?,github_thread=?,biff_changed_at_ms=? WHERE id IN (SELECT thread_id FROM review_messages WHERE github_pr=?) AND json_extract(github_thread,'$.id')=?",
      )
      .run(Number(thread.resolved), JSON.stringify(thread), Date.now(), pr, thread.id);
    this.markDiscussionChanged(pr);
  }

  /** Reconstruct the API snapshot without persisting another copy of its events. */
  get(pr: string, viewer: string): PullTimeline | undefined {
    const status = this.status(pr, viewer);
    if (!status) return;
    const events: PullEvent[] = this.db
      .query<
        MessageRow,
        [string]
      >(`SELECT m.github_id,m.github_kind,m.login,m.published_at,t.thread_key
      FROM review_messages m JOIN review_threads t ON t.id=m.thread_id
      WHERE m.github_pr=? AND m.github_id IS NOT NULL AND m.remote_deleted_at IS NULL ORDER BY CASE m.github_kind WHEN 'issue_comment' THEN 0 ELSE 1 END,m.github_id`)
      .all(pr)
      .map((message) => ({
        key: `${message.github_kind === "issue_comment" ? "general" : "inline"}:${message.github_id}`,
        actor: message.login ?? "",
        at: message.published_at ?? "",
        kind: "reply",
        ...(message.thread_key ? { thread: message.thread_key } : {}),
      }));
    for (const review of this.db
      .query<
        { github_id: number; login: string; submitted_at: string | null; has_body: number | null },
        [string]
      >(`SELECT github_id,login,submitted_at,has_body FROM pr_reviews
      WHERE pr_id=? AND (state IS NULL OR state!='PENDING') AND remote_deleted_at IS NULL ORDER BY github_id`)
      .all(pr)) {
      events.push({
        key: `review:${review.github_id}`,
        actor: review.login,
        at: review.submitted_at ?? "",
        kind: "review",
        ...(review.has_body === null ? {} : { hasBody: Boolean(review.has_body) }),
      });
    }
    return { ...status, events };
  }

  /** Status polling does not need to scan, serialize, or send the complete discussion event list. */
  status(pr: string, viewer: string): Omit<PullTimeline, "events"> | undefined {
    const row = this.db
      .query<StatusRow, [string]>(
        "SELECT head_sha,head_author,review_decision,checks FROM prs WHERE id=?",
      )
      .get(pr);
    if (row?.head_sha == null) return;
    const approvers = this.db
      .query<{ login: string }, [string]>(
        "SELECT login FROM pr_approvers WHERE pr_id=? ORDER BY login",
      )
      .all(pr)
      .map((entry) => entry.login);
    // Comments retain an earlier decision; a later approval or dismissal replaces requested changes.
    const changeRequesters = this.db
      .query<{ login: string }, [string]>(`SELECT login FROM (
      SELECT login,state,ROW_NUMBER() OVER (PARTITION BY lower(login) ORDER BY submitted_at DESC,github_id DESC) AS latest
      FROM pr_reviews WHERE pr_id=? AND state IN ('APPROVED','CHANGES_REQUESTED','DISMISSED') AND remote_deleted_at IS NULL
    ) WHERE latest=1 AND state='CHANGES_REQUESTED' ORDER BY login`)
      .all(pr)
      .map((entry) => entry.login);
    return {
      head: row.head_sha,
      headAuthor: row.head_author ?? "",
      reviewDecision: row.review_decision ?? "",
      checks: row.checks ?? "",
      approvers,
      changeRequesters,
      reviewRequested: viewerRequestedAt(this.db, pr, viewer) !== undefined,
    };
  }

  /**
   * Replace a complete activity snapshot atomically, retaining stable message and review IDs.
   *
   * Returns whether the saved discussion is complete. A conversation import is incomplete when it
   * skipped a row Biff changed after the import started. Reused or metadata-only events are
   * incomplete when the discussion version moved during the fetch.
   */
  save(pr: string, snapshot: ActivitySnapshot): boolean {
    return this.db.transaction(() => {
      const fresh =
        snapshot.discussionVersion === undefined || snapshot.discussionVersion === this.version(pr);
      this.db
        .query(
          "UPDATE prs SET head_sha=?,head_author=?,review_decision=?,review_requested_at_ms=?,checks=? WHERE id=?",
        )
        .run(
          snapshot.head,
          snapshot.headAuthor,
          snapshot.reviewDecision,
          snapshot.reviewRequested ? (snapshot.reviewRequestedAt ?? null) : null,
          snapshot.checks,
          pr,
        );
      const approvers = new Set((snapshot.approvers ?? []).map((login) => login.toLowerCase()));
      for (const login of snapshot.approvers ?? [])
        this.db
          .query(
            "INSERT INTO pr_approvers (pr_id,login) VALUES (?,?) ON CONFLICT(pr_id,login) DO UPDATE SET login=excluded.login",
          )
          .run(pr, login);
      for (const row of this.db
        .query<{ id: number; login: string }, [string]>(
          "SELECT id,login FROM pr_approvers WHERE pr_id=?",
        )
        .all(pr)) {
        if (!approvers.has(row.login.toLowerCase()))
          this.db.query("DELETE FROM pr_approvers WHERE id=?").run(row.id);
      }
      // A conversation import guards Biff's own rows with their stamps, whatever the version.
      let complete = fresh;
      const startedAt = snapshot.startedAt ?? Date.now();
      if (snapshot.conversation) complete = this.conversation(pr, snapshot.conversation, startedAt);
      else if (fresh && !snapshot.reuseDiscussion) this.events(pr, snapshot.events, startedAt);
      this.markDiscussionChanged(pr);
      return complete;
    })();
  }

  /**
   * Import full comment text and review decisions after all remote pages were read successfully.
   *
   * `startedAt` is when the import began reading GitHub. A row Biff changed at or after that time is
   * newer than what GitHub sent, so the import neither overwrites it nor marks it deleted. Returns
   * whether it imported every row; callers don't treat a partial import as up to date with GitHub.
   */
  conversation(pr: string, conversation: Conversation, startedAt: number): boolean {
    return this.db.transaction(() => {
      // Each import below runs; `skipped` only remembers whether any of them left a row alone.
      let skipped = false;
      for (const comment of conversation.comments)
        if (!this.importComment(pr, comment, "issue_comment", startedAt)) skipped = true;
      for (const comment of conversation.inline)
        if (!this.importComment(pr, comment, "inline_comment", startedAt)) skipped = true;
      for (const review of conversation.reviews)
        if (!this.importReview(pr, review, startedAt)) skipped = true;
      const keys = new Set([
        ...conversation.comments.map((comment) => `general:${comment.id}`),
        ...conversation.inline.map((comment) => `inline:${comment.id}`),
        ...conversation.reviews.map((review) => `review:${review.id}`),
      ]);
      if (!this.markMissing(pr, keys, startedAt)) skipped = true;
      this.markDiscussionChanged(pr);
      this.db.query("UPDATE prs SET conversation_refreshed_at_ms=? WHERE id=?").run(Date.now(), pr);
      return !skipped;
    })();
  }

  /** Record a review Biff submitted, stamped so an import that started earlier keeps it. */
  review(pr: string, review: DiscussionComment): void {
    this.writeReview(pr, review, Date.now());
  }

  /** Import one review from GitHub, unless Biff recorded it after `startedAt`; returns whether it did. */
  private importReview(pr: string, review: DiscussionComment, startedAt: number): boolean {
    if (this.reviewChangedSince(pr, review.id, startedAt)) return false;
    this.writeReview(pr, review, null);
    return true;
  }

  /** Upsert a review; `stamp` is Biff's change time, or null to keep the row's stamp. */
  private writeReview(pr: string, review: DiscussionComment, stamp: number | null): void {
    // Transport receipt markers are not human feedback and must not make an empty review unread.
    const body = withoutPublicationMarker(review.body ?? "");
    this.db
      .query(`INSERT INTO pr_reviews (pr_id,github_id,login,state,body,has_body,submitted_at,commit_sha,url,biff_changed_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(pr_id,github_id) DO UPDATE SET login=excluded.login,state=excluded.state,body=excluded.body,
      has_body=excluded.has_body,submitted_at=excluded.submitted_at,commit_sha=excluded.commit_sha,url=excluded.url,remote_deleted_at=NULL,
      biff_changed_at_ms=COALESCE(excluded.biff_changed_at_ms,pr_reviews.biff_changed_at_ms)`)
      .run(
        pr,
        review.id,
        review.user.login,
        review.state ?? null,
        body,
        Number(Boolean(body.trim())),
        review.submitted_at ?? null,
        review.commit_id ?? null,
        review.html_url,
        stamp,
      );
    this.markDiscussionChanged(pr);
  }

  /** Whether Biff recorded this review at or after `startedAt`. */
  private reviewChangedSince(pr: string, githubId: number, startedAt: number): boolean {
    const row = this.db
      .query<{ biff_changed_at_ms: number | null }, [string, number]>(
        "SELECT biff_changed_at_ms FROM pr_reviews WHERE pr_id=? AND github_id=?",
      )
      .get(pr, githubId);
    return (row?.biff_changed_at_ms ?? -1) >= startedAt;
  }

  /**
   * Metadata-only events preserve unread state until a complete discussion fetch fills in text.
   *
   * Known messages may be newer than the old inbox cache; retain their author and publication date.
   */
  private events(pr: string, events: PullEvent[], startedAt: number) {
    for (const event of events) {
      const id = Number(event.key.slice(event.key.indexOf(":") + 1));
      if (event.kind === "review") {
        this.db
          .query(`INSERT INTO pr_reviews (pr_id,github_id,login,submitted_at,has_body) VALUES (?,?,?,?,?)
          ON CONFLICT(pr_id,github_id) DO UPDATE SET
          login=CASE WHEN pr_reviews.body IS NULL THEN excluded.login ELSE pr_reviews.login END,
          submitted_at=CASE WHEN pr_reviews.body IS NULL THEN excluded.submitted_at ELSE pr_reviews.submitted_at END,
          has_body=CASE WHEN pr_reviews.body IS NULL THEN excluded.has_body ELSE pr_reviews.has_body END,remote_deleted_at=NULL`)
          .run(
            pr,
            id,
            event.actor,
            event.at,
            event.hasBody === undefined ? null : Number(event.hasBody),
          );
      } else {
        const kind = event.key.startsWith("general:") ? "issue_comment" : "inline_comment";
        const existing = this.db
          .query<{ id: string }, [string, string, number]>(
            "SELECT id FROM review_messages WHERE github_pr=? AND github_kind=? AND github_id=?",
          )
          .get(pr, kind, id);
        const thread = this.thread(
          pr,
          kind === "issue_comment" ? "general" : (event.thread ?? null),
          kind === "issue_comment" ? "general" : "inline",
          id,
        );
        this.db
          .query(`INSERT INTO review_messages (id,thread_id,author,login,body,created_at,sequence,github_pr,github_kind,github_id,published_at,body_known)
          VALUES (?,?,'user',?,'',?,0,?,?,?,?,0) ON CONFLICT(id) DO UPDATE SET
          login=CASE WHEN review_messages.body_known=0 THEN excluded.login ELSE review_messages.login END,
          published_at=CASE WHEN review_messages.body_known=0 THEN excluded.published_at ELSE review_messages.published_at END,remote_deleted_at=NULL`)
          .run(
            existing?.id ?? crypto.randomUUID(),
            thread,
            event.actor,
            event.at,
            pr,
            kind,
            id,
            event.at,
          );
      }
    }
    this.markMissing(pr, new Set(events.map((event) => event.key)), startedAt);
  }

  /**
   * General conversations have no anchor; inline metadata can wait for its original coordinates.
   *
   * Reuse a publication's local thread before resolving aliases, including threads linked to a working copy.
   */
  private thread(
    pr: string,
    key: string | null,
    kind: "inline" | "general",
    githubId: number,
  ): string {
    const existing = this.db
      .query<
        { id: string },
        [string, string, number]
      >(`SELECT t.id FROM review_threads t JOIN review_messages m ON m.thread_id=t.id
      WHERE m.github_pr=? AND m.github_kind=? AND m.github_id=?`)
      .get(
        pr,
        kind === "general" ? "issue_comment" : "inline_comment",
        kind === "inline" && key ? Number(key.slice(7)) : githubId,
      );
    if (existing) {
      this.db.query("UPDATE review_threads SET thread_key=? WHERE id=?").run(key, existing.id);
      return existing.id;
    }
    const review = this.db.transaction(() => {
      const identity = findOrCreateReviewInTransaction(this.db, pr);
      this.db.query("UPDATE reviews SET pr=COALESCE(pr,?) WHERE id=?").run(pr, identity.id);
      return identity;
    })();
    const same = key
      ? this.db
          .query<{ id: string }, [string, string]>(
            "SELECT id FROM review_threads WHERE review_id=? AND thread_key=?",
          )
          .get(review.id, key)
      : null;
    if (same) return same.id;
    return createGitHubThread(this.db, review.id, kind, key);
  }

  /**
   * Save GitHub's receipt for a comment Biff just published, stamped so an older import keeps it.
   *
   * `publishedFrom` names the local message the comment was published from.
   */
  comment(
    pr: string,
    comment: DiscussionComment,
    kind: "issue_comment" | "inline_comment",
    publishedFrom?: string,
  ): void {
    this.writeComment(pr, comment, kind, publishedFrom, Date.now());
  }

  /**
   * Import one comment from GitHub, unless Biff changed it after `startedAt`; returns whether it did.
   *
   * Biff's change is newer when it published, edited or deleted the message, or resolved its thread.
   */
  private importComment(
    pr: string,
    comment: DiscussionComment,
    kind: "issue_comment" | "inline_comment",
    startedAt: number,
  ): boolean {
    const stamp = this.db.query<
      { message: number | null; thread: number | null },
      [string, string, number]
    >(`SELECT m.biff_changed_at_ms AS message,t.biff_changed_at_ms AS thread
      FROM review_messages m JOIN review_threads t ON t.id=m.thread_id
      WHERE m.github_pr=? AND m.github_kind=? AND m.github_id=?`);
    const message = stamp.get(pr, kind, comment.id);
    // Every comment of an inline thread carries the thread's resolution, so a new reply checks
    // its root's thread. I.e. a reply 7 to root 5 looks up the thread holding comment 5.
    const root = comment.in_reply_to_id ? stamp.get(pr, kind, comment.in_reply_to_id) : message;
    if ((message?.message ?? -1) >= startedAt || (root?.thread ?? -1) >= startedAt) return false;
    this.writeComment(pr, comment, kind, undefined, null);
    return true;
  }

  /**
   * Fill canonical comment rows without changing their local publication identities.
   *
   * An inline comment that Biff published becomes its local message rather than a second copy; see
   * `claimPublication`. `publishedFrom` names that message when the caller just published it.
   * A new inline root also gets its GitHub coordinates as an anchor, which Biff needs to show and
   * follow the thread in the diff. `stamp` is Biff's change time, or null to keep the row's stamp.
   */
  private writeComment(
    pr: string,
    comment: DiscussionComment,
    kind: "issue_comment" | "inline_comment",
    publishedFrom: string | undefined,
    stamp: number | null,
  ): void {
    if (kind === "inline_comment") this.claimPublication(pr, comment, publishedFrom);
    const thread = this.thread(
      pr,
      kind === "issue_comment" ? "general" : `inline:${comment.in_reply_to_id ?? comment.id}`,
      kind === "issue_comment" ? "general" : "inline",
      comment.id,
    );
    const body = withoutPublicationMarker(comment.body ?? "");

    // A new message goes after the thread's existing ones. I.e. a GitHub reply to a local thread
    // whose messages have sequences 1 and 2 gets 3. Updates keep their sequence.
    this.db
      .query(`INSERT INTO review_messages (id,thread_id,author,login,body,created_at,sequence,github_pr,github_kind,github_id,github_url,published_at,body_known,biff_changed_at_ms)
      VALUES (?,?,'user',?,?,?,(SELECT COALESCE(MAX(sequence),0)+1 FROM review_messages WHERE thread_id=?),?,?,?,?,?,1,?) ON CONFLICT(github_pr,github_kind,github_id) DO UPDATE SET
      thread_id=excluded.thread_id,login=excluded.login,body=CASE WHEN review_messages.author='agent' AND substr(excluded.body,1,12)='**Agent:**\n\n' THEN substr(excluded.body,13) ELSE excluded.body END,
      github_url=excluded.github_url,published_at=excluded.published_at,body_known=1,remote_deleted_at=NULL,
      biff_changed_at_ms=COALESCE(excluded.biff_changed_at_ms,review_messages.biff_changed_at_ms)`)
      .run(
        crypto.randomUUID(),
        thread,
        comment.user.login,
        body,
        comment.created_at ?? "",
        thread,
        pr,
        kind,
        comment.id,
        comment.html_url,
        comment.created_at ?? "",
        stamp,
      );

    // A thread that Biff started, or that a follow-up flag created, already has an anchor; keep it.
    if (kind === "inline_comment" && !comment.in_reply_to_id && comment.path) {
      const line = comment.original_line ?? comment.line ?? 1;
      this.db
        .query(`INSERT INTO thread_anchors (thread_id,path,side,line,end_line,commit_id,excerpt)
        SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM thread_anchors WHERE thread_id=?)`)
        .run(
          thread,
          comment.path,
          comment.side ?? "RIGHT",
          line,
          line,
          comment.original_commit_id ?? comment.commit_id ?? "",
          comment.diff_hunk ?? body,
          thread,
        );
    }
    this.markDiscussionChanged(pr);
    // Bodies and publication identity stay relational; only GitHub-only coordinates need JSON.
    const {
      id,
      body: ignoredBody,
      user,
      html_url,
      created_at,
      reviewThread,
      biffAttachment,
      biffResolved,
      ...context
    } = comment;
    this.db
      .query(
        "UPDATE review_messages SET github_context=? WHERE github_pr=? AND github_kind=? AND github_id=?",
      )
      .run(
        JSON.stringify({ ...context, ...(user.type ? { user: { type: user.type } } : {}) }),
        pr,
        kind,
        id,
      );
    if (reviewThread)
      this.db
        .query("UPDATE review_threads SET github_thread=?,resolved=? WHERE id=?")
        .run(JSON.stringify(reviewThread), Number(reviewThread.resolved), thread);
  }

  /**
   * Give a local message the GitHub ID of the comment it was published as, if it has none yet.
   *
   * That happens when GitHub accepted a publish but its response was lost, or the daemon stopped
   * before saving it. The comment's hidden marker names the local thread and message. Its text must
   * also match: a message edited after an unconfirmed publish stays unsent, and the published
   * comment is imported on its own. `publishedFrom` is a message the caller just published under
   * another marker, so its text is not compared.
   */
  private claimPublication(pr: string, comment: DiscussionComment, publishedFrom?: string): void {
    const review = findReview(this.db, pr);
    if (!review) return;
    const known = this.db
      .query(
        "SELECT 1 FROM review_messages WHERE github_pr=? AND github_kind='inline_comment' AND github_id=?",
      )
      .get(pr, comment.id);
    if (known) return;
    const marker = publicationMarkerIds(comment.body ?? "");
    const id = publishedFrom ?? marker?.messageId;
    if (id === undefined) return;
    const local = this.db
      .query<
        { thread_id: string; author: string; body: string },
        [string, string]
      >(`SELECT m.thread_id,m.author,m.body FROM review_messages m JOIN review_threads t ON t.id=m.thread_id
      WHERE m.id=? AND t.review_id=? AND m.github_id IS NULL`)
      .get(id, review.id);
    if (!local) return;

    // A marker match needs the marker's thread and the same text; `publishedFrom` needs neither.
    // Biff publishes an agent's message with an "**Agent:**" heading; see `publishThread`.
    const published = `${local.author === "agent" ? "**Agent:**\n\n" : ""}${local.body}`;
    if (
      publishedFrom === undefined &&
      (local.thread_id !== marker!.threadId ||
        published !== withoutPublicationMarker(comment.body ?? ""))
    )
      return;
    this.db
      .query(
        "UPDATE review_messages SET github_pr=?,github_kind='inline_comment',github_id=? WHERE id=?",
      )
      .run(pr, comment.id, id);
  }

  /**
   * Store explicit bot reopens as well as resolutions; remote refreshes leave this flag alone.
   *
   * Returns whether the PR has that comment.
   */
  resolveComment(pr: string, id: number, resolved: boolean): boolean {
    const result = this.db
      .query(`UPDATE review_messages SET biff_resolved=?
      WHERE github_pr=? AND github_kind='issue_comment' AND github_id=? AND remote_deleted_at IS NULL`)
      .run(Number(resolved), pr, id);
    return result.changes > 0;
  }

  /**
   * Reflect an acknowledged remote edit or deletion without waiting for another full fetch.
   *
   * A deleted message stays as a stamped tombstone, so an import that started earlier cannot bring it back.
   */
  editOrDeleteComment(pr: string, id: number, kind: "inline" | "general", body?: string) {
    const githubKind = kind === "inline" ? "inline_comment" : "issue_comment";
    if (body === undefined)
      this.db
        .query(
          "UPDATE review_messages SET remote_deleted_at=?,biff_changed_at_ms=? WHERE github_pr=? AND github_kind=? AND github_id=?",
        )
        .run(new Date().toISOString(), Date.now(), pr, githubKind, id);
    else
      this.db
        .query(
          "UPDATE review_messages SET body=?,body_known=1,biff_changed_at_ms=? WHERE github_pr=? AND github_kind=? AND github_id=?",
        )
        .run(body, Date.now(), pr, githubKind, id);
    this.markDiscussionChanged(pr);
  }

  /**
   * Mark remote comments and reviews that a complete import didn't return as deleted.
   *
   * Local drafts and history remain stored. A row Biff changed at or after `startedAt` stays, since
   * GitHub may have accepted it after the import read that page. Returns whether it skipped none.
   */
  private markMissing(pr: string, keys: Set<string>, startedAt: number): boolean {
    const at = new Date().toISOString();
    let complete = true;
    for (const message of this.db
      .query<
        { id: string; github_kind: string; github_id: number; biff_changed_at_ms: number | null },
        [string]
      >(
        "SELECT id,github_kind,github_id,biff_changed_at_ms FROM review_messages WHERE github_pr=? AND github_id IS NOT NULL AND remote_deleted_at IS NULL",
      )
      .all(pr)) {
      const key = `${message.github_kind === "issue_comment" ? "general" : "inline"}:${message.github_id}`;
      if (keys.has(key)) continue;
      if ((message.biff_changed_at_ms ?? -1) >= startedAt) complete = false;
      else
        this.db
          .query("UPDATE review_messages SET remote_deleted_at=? WHERE id=?")
          .run(at, message.id);
    }
    for (const review of this.db
      .query<{ id: number; github_id: number; biff_changed_at_ms: number | null }, [string]>(
        "SELECT id,github_id,biff_changed_at_ms FROM pr_reviews WHERE pr_id=? AND remote_deleted_at IS NULL",
      )
      .all(pr)) {
      if (keys.has(`review:${review.github_id}`)) continue;
      if ((review.biff_changed_at_ms ?? -1) >= startedAt) complete = false;
      else this.db.query("UPDATE pr_reviews SET remote_deleted_at=? WHERE id=?").run(at, review.id);
    }
    return complete;
  }
}

/**
 * When GitHub last requested the viewer's review, in epoch ms, while that request is outstanding.
 *
 * Two things answer a request: GitHub drops it once the viewer submits a review, and Biff's Archive
 * removes it. So a review or archive after the request answers it, even when a refresh that started
 * before them still saw the request. I.e. a request at 10:00 and my review or archive at 10:05
 * leave nothing outstanding; a request at 10:10 is outstanding.
 */
export function viewerRequestedAt(db: Database, pr: string, viewer: string): number | undefined {
  const row = db
    .query<
      { requested_at_ms: number | null; reviewed_at: string | null; archived_at_ms: number | null },
      [string, string]
    >(
      `SELECT p.review_requested_at_ms AS requested_at_ms,
      (SELECT max(r.submitted_at) FROM pr_reviews r WHERE r.pr_id=p.id AND r.login=? COLLATE NOCASE
        AND r.state IS NOT NULL AND r.state!='PENDING' AND r.remote_deleted_at IS NULL) AS reviewed_at,
      (SELECT s.archived_at_ms FROM pr_user_state s WHERE s.id=p.id) AS archived_at_ms
      FROM prs p WHERE p.id=?`,
    )
    .get(viewer, pr);
  if (row?.requested_at_ms == null) return;
  // A review without a parseable time can't be ordered, so the request stands.
  const reviewedAt = Date.parse(row.reviewed_at ?? "");
  const answered =
    reviewedAt >= row.requested_at_ms || (row.archived_at_ms ?? -1) >= row.requested_at_ms;
  return answered ? undefined : row.requested_at_ms;
}
