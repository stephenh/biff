import type { GitHubComment } from "../../shared/discussions/githubComments";
import type { ReviewSubmission } from "../../shared/discussions/pendingReview";
import type { Storage } from "../database/storage";
import type {
  CommentKind,
  GitHubClient,
  InlinePendingComment,
  ThreadResolution,
} from "../github/githubClient";
import { writeOutcomeUnknown } from "../github/ghCommand";
import { saveCommentReceipt } from "../pullRequests/conversationImport";
import { findOrCreateReview } from "../reviews/reviews";
import { prAlias } from "../../shared/reviewAlias";
import { updateGitHubMessage, updateGitHubResolution } from "./threadStore";

/**
 * Publishes comments and reviews to GitHub at most once, and saves what GitHub accepted.
 *
 * A retry with the same submission ID joins the write while it's in flight. Afterwards, the retry
 * finds GitHub's copy by its hidden marker, so it never posts twice.
 */
export class Publication {
  private commentWrites = new Map<string, Promise<GitHubComment>>();
  private reviewWrites = new Map<string, Promise<GitHubComment>>();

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

  /** Publish one line comment against the exact head shown in the diff. */
  inlineComment(
    repo: string,
    number: number,
    commitId: string,
    comment: InlinePendingComment,
    submissionId?: string,
  ): Promise<GitHubComment> {
    return this.publishComment(repo, number, "inline", submissionId, () =>
      this.github.postInlineComment(repo, number, commitId, comment, submissionId),
    );
  }

  /** Recover a published inline comment before requiring its old hunk to still exist. */
  async submittedComment(
    repo: string,
    number: number,
    submissionId: string,
  ): Promise<GitHubComment | undefined> {
    const pending = this.commentWrites.get(`${prAlias(repo, number)}:${submissionId}`);
    if (pending) return pending;
    return this.github.findPublishedComment(repo, number, "inline", submissionId);
  }

  /**
   * Post a comment at most once per `submissionId`, since an earlier post may have reached GitHub.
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
  ): Promise<GitHubComment> {
    if (submissionId === undefined) return post();
    const key = `${prAlias(repo, number)}:${submissionId}`;
    const pending = this.commentWrites.get(key);
    if (pending) return pending;

    const task = this.github
      .findPublishedComment(repo, number, kind, submissionId)
      .then((published) => published ?? post());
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
  ): Promise<GitHubComment> {
    if (submissionId !== undefined) {
      const key = `${prAlias(repo, number)}:${submissionId}`;
      const existing = this.reviewWrites.get(key);
      if (existing) return existing;
      const task = this.publishReview(repo, number, submission, submissionId);
      this.reviewWrites.set(key, task);
      void task.catch(() => this.reviewWrites.delete(key));
      return task;
    }
    return this.github.submitReview(repo, number, submission);
  }

  /**
   * The review GitHub already accepted for `submissionId`, if any.
   *
   * Callers check it before validating anchors, because a published review's hunks may have
   * changed since.
   */
  async submittedReview(
    repo: string,
    number: number,
    submissionId: string,
    submission?: ReviewSubmission,
  ): Promise<GitHubComment | undefined> {
    const pending = this.reviewWrites.get(`${prAlias(repo, number)}:${submissionId}`);
    if (pending) return pending;
    return this.github.findSubmittedReview(repo, number, submissionId, submission);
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
    submissionId: string,
  ): Promise<GitHubComment> {
    try {
      const receipt = await this.github.findSubmittedReview(repo, number, submissionId, submission);
      if (receipt) return receipt;
      return await this.github.submitReview(repo, number, submission, submissionId);
    } catch (cause) {
      if (!writeOutcomeUnknown(cause)) throw cause;
      try {
        const receipt = await this.github.findSubmittedReview(
          repo,
          number,
          submissionId,
          submission,
        );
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
