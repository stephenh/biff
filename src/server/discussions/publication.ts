import type { GitHubComment } from "../../shared/discussions/githubComments";
import type { ReviewSubmission } from "../../shared/discussions/pendingReview";
import type { Storage } from "../database/storage";
import { bodyDigest } from "../github/publicationMarkers";
import type {
  CommentKind,
  GitHubClient,
  InlinePendingComment,
  ThreadResolution,
} from "../github/githubClient";
import { writeOutcomeUnknown } from "../github/ghCommand";
import { saveCommentReceipt } from "../pullRequests/conversationImport";
import { findOrCreateReview } from "../reviews/reviews";
import { prAlias } from "../../shared/reviews/reviewAliases";
import { updateGitHubMessage } from "../stores/reviewMessageStore";
import { updateGitHubResolution } from "../stores/reviewThreadStore";

const missingReceipt =
  "GitHub may already have published this comment. Retry checks for its receipt. If you confirm it is missing on GitHub, remove the draft and add it again.";

/**
 * Publishes comments and reviews to GitHub at most once, and saves what GitHub accepted.
 *
 * A retry joins the write while it's in flight. Afterwards, it finds GitHub's copy by its
 * hidden marker. Pending comments keep their ID across edits, so also match their text.
 */
export class Publication {
  private commentWrites = new Map<string, Promise<GitHubComment>>();
  private reviewWrites = new Map<string, Promise<GitHubComment>>();
  /** A second tab can try to post a comment before the first tab's review reaches GitHub. */
  private reviewing = new Set<string>();
  /** GitHub can accept a write before its comment lists show it, even if the gateway timed out. */
  private receiptRequired = new Set<string>();

  constructor(
    private storage: Storage,
    private github: Pick<
      GitHubClient,
      | "postComment"
      | "postInlineComment"
      | "findPublishedComment"
      | "submitReview"
      | "findSubmittedReview"
      | "setThreadResolved"
      | "editOwnComment"
      | "deleteOwnComment"
    >,
  ) {}

  /** Post a general PR comment, or reply to an existing inline thread. */
  async comment(
    repo: string,
    number: number,
    body: string,
    replyTo?: number,
    submissionId?: string,
  ): Promise<GitHubComment> {
    const comment = await this.publishComment(
      repo,
      number,
      replyTo === undefined ? "general" : "inline",
      submissionId,
      () => this.github.postComment(repo, number, body, { replyTo, submissionId }),
    );
    // An inline reply's receipt goes on its existing local message, which ThreadSync or the thread
    // publisher saves. Saving a second message here would race that save for the unique GitHub ID.
    if (replyTo === undefined) {
      await findOrCreateReview(this.storage, prAlias(repo, number));
      this.storage.db.transaction(() =>
        saveCommentReceipt(this.storage.db, prAlias(repo, number), comment, "issue_comment"),
      )();
    }
    return comment;
  }

  /**
   * Recover a previous post before requiring its hunk to still exist.
   *
   * A review and an immediate post claim the same pending comment. Older browsers also
   * supplied a separate submission ID, which older servers used for the GitHub receipt.
   */
  inlineComment(
    repo: string,
    number: number,
    commitId: string,
    comment: InlinePendingComment,
    submissionId?: string,
    prepare?: () => Promise<{ commitId: string; comment: InlinePendingComment }>,
  ): Promise<GitHubComment> {
    const marker = comment.id ?? submissionId;
    return this.publishComment(
      repo,
      number,
      "inline",
      marker,
      async () => {
        if (submissionId && submissionId !== marker) {
          // The old submission ID named one version, even if the reader later edited it on GitHub.
          const legacy = await this.github.findPublishedComment(
            repo,
            number,
            "inline",
            submissionId,
          );
          if (legacy) return legacy;
        }
        const target = prepare ? await prepare() : { commitId, comment };
        try {
          return await this.github.postInlineComment(
            repo,
            number,
            target.commitId,
            target.comment,
            marker,
          );
        } catch (cause) {
          // A gateway failure can hide an accepted post until GitHub's comment list catches up.
          if (comment.id && writeOutcomeUnknown(cause))
            this.receiptRequired.add(commentKey(repo, number, comment.id, comment.body));
          throw cause;
        }
      },
      comment.id ? comment.body : undefined,
    );
  }

  /**
   * Post each version of a comment once, since an earlier post may have reached GitHub.
   *
   * A retry joins a post still in flight, or finds GitHub's comment by its hidden marker, even
   * after a restart. Without a `submissionId`, `post` runs once.
   */
  private publishComment(
    repo: string,
    number: number,
    kind: CommentKind,
    submissionId: string | undefined,
    post: () => Promise<GitHubComment>,
    expectedBody?: string,
  ): Promise<GitHubComment> {
    if (submissionId === undefined) return post();
    const key = commentKey(repo, number, submissionId, expectedBody);
    if (this.reviewing.has(key))
      return Promise.reject(
        new Error("A review is already posting this comment. Refresh before retrying."),
      );
    const pending = this.commentWrites.get(key);
    if (pending) return pending;

    const task = this.github
      .findPublishedComment(repo, number, kind, submissionId, expectedBody)
      .then((published) => {
        if (published) return published;
        if (this.receiptRequired.has(key)) throw new Error(missingReceipt);
        return post();
      });
    this.commentWrites.set(key, task);
    void task.catch(() => this.commentWrites.delete(key));
    return task;
  }

  /** Submit a review against the exact head the person reviewed. */
  async submitReview(
    repo: string,
    number: number,
    submission: ReviewSubmission,
    submissionId?: string,
    prepare?: () => Promise<ReviewSubmission>,
  ): Promise<GitHubComment> {
    if (submissionId !== undefined) {
      const key = `${prAlias(repo, number)}:${submissionId}`;
      const existing = this.reviewWrites.get(key);
      if (existing) return existing;
      const task = this.publishReview(repo, number, submission, submissionId, prepare);
      this.reviewWrites.set(key, task);
      void task.catch(() => this.reviewWrites.delete(key));
      return task;
    }
    return this.publishReview(repo, number, submission, undefined, prepare);
  }

  /**
   * Recover an interrupted write by its receipt, never by blindly sending the review again.
   *
   * When the write fails in a way that GitHub may still have accepted, and no receipt turns up,
   * the error says the outcome is unknown. Retry then checks for the receipt before submitting.
   */
  private async publishReview(
    repo: string,
    number: number,
    submission: ReviewSubmission,
    submissionId?: string,
    prepare?: () => Promise<ReviewSubmission>,
  ): Promise<GitHubComment> {
    // Claim the comments before the first GitHub read so two tabs cannot send them together.
    const keys = submission.comments.flatMap((comment) =>
      comment.id ? [commentKey(repo, number, comment.id, comment.body)] : [],
    );
    if (keys.some((key) => this.reviewing.has(key)))
      throw new Error("Another review is posting this comment. Refresh before submitting.");
    // An inline retry may have found a comment from this very review. Allow recovery, but
    // block a new write even if GitHub's reads have not caught up with a standalone post yet.
    const posted = keys.some((key) => this.commentWrites.has(key));
    // Older callers omit the review ID. Give their review a marker so its individual comment
    // receipts still prevent a second post after a restart. Summary-only calls stay unmarked.
    if (keys.length) submissionId ??= crypto.randomUUID();
    const github = this.github;
    for (const key of keys) this.reviewing.add(key);
    let receipt: GitHubComment | undefined;
    try {
      if (submissionId) {
        receipt = await github
          .findSubmittedReview(repo, number, submissionId, submission, true)
          .catch(recover);
        if (receipt) return receipt;
      }
      if (posted)
        throw new Error(
          "A comment in this review is already posting or published. Refresh before submitting.",
        );
      if (keys.some((key) => this.receiptRequired.has(key))) throw new Error(missingReceipt);
      // A retry can recover its review even if the original hunks no longer exist.
      const current = prepare ? await prepare() : submission;
      receipt = await github.submitReview(repo, number, current, submissionId).catch((cause) => {
        // Only a write can have reached GitHub. Failed lookups and diff reads leave drafts retryable.
        if (writeOutcomeUnknown(cause)) for (const key of keys) this.receiptRequired.add(key);
        return recover(cause);
      });
      return receipt;
    } finally {
      for (const key of keys) {
        this.reviewing.delete(key);
        if (receipt) this.receiptRequired.add(key);
      }
    }

    /** A failed receipt lookup or write leaves publication uncertain. A failed diff read does not. */
    async function recover(cause: unknown): Promise<GitHubComment> {
      if (!submissionId || !writeOutcomeUnknown(cause)) throw cause;
      try {
        const receipt = await github.findSubmittedReview(repo, number, submissionId, submission);
        if (receipt) return receipt;
      } catch {
        /* No receipt means unconfirmed, not rejected or safe to resend automatically. */
      }
      throw new Error(
        "GitHub didn't confirm whether it accepted your review. Your review is saved in Biff, but publication is unconfirmed. Retry will check GitHub before resubmitting.",
      );
    }
  }

  /** Resolve or reopen one of this PR's threads on GitHub, and save GitHub's answer. */
  async resolveThread(
    repo: string,
    number: number,
    id: string,
    resolved: boolean,
  ): Promise<ThreadResolution> {
    const resolution = await this.github.setThreadResolved(repo, number, id, resolved);
    updateGitHubResolution(this.storage.db, prAlias(repo, number), resolution, Date.now());
    return resolution;
  }

  /**
   * Edit or delete one of the viewer's comments on GitHub, then save the change locally.
   *
   * A deletion that GitHub already applied still removes the saved local copy, so a retry
   * after a lost response finishes the job. An edit to a missing comment fails.
   */
  async editOrDeleteComment(
    repo: string,
    number: number,
    id: number,
    kind: CommentKind,
    body?: string,
  ): Promise<void> {
    if (body === undefined) await this.github.deleteOwnComment(repo, number, id, kind);
    else if ((await this.github.editOwnComment(repo, number, id, kind, body)) === "missing")
      throw new Error("Comment not found in this PR");
    updateGitHubMessage(this.storage.db, prAlias(repo, number), id, kind, body);
  }
}

/** A pending comment keeps its ID across edits. Other submissions have a fresh ID per version. */
function commentKey(repo: string, number: number, submissionId: string, body?: string): string {
  return JSON.stringify([
    prAlias(repo, number),
    submissionId,
    body === undefined ? null : bodyDigest(body),
  ]);
}
