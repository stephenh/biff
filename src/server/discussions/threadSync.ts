import { savePendingReview, readPendingReview } from "./pendingReviews";
import { notifyDiscussion, updateDiscussion, readDiscussion } from "./discussionThreads";
import { needsPrComparison, recordLatestHunks } from "../progress/logicalHunks";
import { beginHunkGeneration } from "../progress/hunkGenerations";
import { queryHasHunks } from "../stores/logicalHunkStore";
import { queryFollowsReview } from "../stores/prUserStateStore";
import { queryAttachmentHead, upsertAttachmentHead } from "../stores/threadAttachmentHeadStore";
import { queryReviewByAlias } from "../stores/reviewStore";
import { recordPullRequest, findOrCreateReview } from "../reviews/reviews";
import {
  anchorComment,
  commentHunks,
  followComment,
  threadAttachment,
  type CommentHunks,
} from "../../shared/discussions/commentHunks";
import type { CommentAttachment, GitHubComment } from "../../shared/discussions/githubComments";
import type {
  PendingComment,
  PendingReview,
  ReviewSubmission,
} from "../../shared/discussions/pendingReview";
import type { PullRequest, PullRequestDiff } from "../../shared/pullRequests/pullRequests";
import type { ReviewLine, ReviewThread } from "../../shared/discussions/discussion";
import type { GitHubClient } from "../github/githubClient";
import type { FileSources } from "../pullRequests/fileSources";
import type { Storage } from "../database/storage";
import { classifyPrHunks, needsPrHunks } from "../progress/recordPrHunks";
import { reviewReconciliation, waitForReviewState } from "../reviews/reconciliationJobs";
import type { PullRequestRef, ReviewId } from "../../shared/reviews/reviews";
import { prAlias } from "../../shared/reviews/reviewAliases";
import { errorMessage } from "../../shared/errors";

/** Move Biff attachments independently of GitHub's immutable publication coordinates. */
export class ThreadSync {
  private running = new Map<string, Promise<void>>();
  private patches = new Map<string, Promise<{ patch: string; hunks: CommentHunks }>>();

  constructor(
    private storage: Storage,
    private viewer: string,
    private github: Pick<GitHubClient, "pullRequest" | "patch">,
    private sources: Pick<FileSources, "contents">,
  ) {}

  /** Read the pending review after its draft comments have moved to the current comparison. */
  async pendingReview(
    pr: PullRequestRef,
    findOrCreateReviewId: () => Promise<ReviewId>,
  ): Promise<PendingReview> {
    const alias = prAlias(pr.repo, pr.number);
    await waitForReviewState(this.storage, alias);
    // Reconciliation moves threads before it classifies hunks. If it's still classifying,
    // the draft locations are ready and another refresh would repeat the move.
    if (reviewReconciliation(this.storage, alias)?.state !== "running")
      await this.refresh(pr.repo, pr.number);
    return readPendingReview(this.storage, await findOrCreateReviewId());
  }

  /**
   * Save an exact source anchor before acknowledging a review comment, even if the PR has since moved.
   *
   * The durable write succeeds independently of attachment refresh; a failed read must not undo acknowledged text.
   */
  async savePendingReview(
    repo: string,
    number: number,
    pendingReview: PendingReview,
    addOnly = false,
  ): Promise<PendingReview> {
    const alias = prAlias(repo, number);
    const threads: ReviewThread[] = [];
    for (const comment of pendingReview.comments) {
      if (!comment.id) throw new Error("Missing review comment ID");
      const commitId = comment.commitId ?? pendingReview.commitId;
      const baseCommitId = comment.baseCommitId;
      // Save the comment before any GitHub read. A later sync can find its hunk from these
      // commit coordinates, even after a timeout or a daemon restart.
      const anchored = comment;
      threads.push({
        id: comment.id,
        kind: "pendingReview",
        resolved: false,
        humanChangeVersion: 1,
        anchor: {
          path: comment.path,
          side: comment.side,
          line: comment.line,
          endLine: comment.line,
          commitId,
          ...(baseCommitId ? { baseCommitId } : {}),
          excerpt: anchored.anchor?.text ?? comment.body,
        },
        ...(anchored.anchor ? { hunk: anchored.anchor } : {}),
        messages: [
          {
            id: comment.id,
            author: "user",
            body: comment.body,
            sequence: 1,
            createdAt: new Date().toISOString(),
          },
        ],
      });
    }
    await savePendingReview(
      this.storage,
      (await findOrCreateReview(this.storage, alias)).id,
      pendingReview,
      threads,
      addOnly,
    );
    try {
      await this.refresh(repo, number);
    } catch (cause) {
      console.warn("Pending review saved; attachment refresh will retry:", errorMessage(cause));
    }
    // The refresh made GitHub calls, so look the review up again in case it was merged meanwhile.
    return readPendingReview(this.storage, (await findOrCreateReview(this.storage, alias)).id);
  }

  /**
   * Move the PR's threads to its current comparison; see `sync`.
   *
   * Calls for one PR run one at a time. I.e. if the author pushes during one call, the next call still syncs
   * the new head.
   *
   * Pass `known` when the caller just read the PR. Then `sync` makes no request for an unchanged comparison,
   * and one fewer for a new one. An outdated `known` is safe, because `sync` reads the PR again before it
   * saves anything. Without `known` or `review`, `sync` reads the PR first.
   */
  refresh(
    repo: string,
    number: number,
    review?: PullRequestDiff,
    known?: PullRequest,
  ): Promise<void> {
    const alias = prAlias(repo, number);
    const previous = this.running.get(alias) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(() => this.sync(repo, number, review, 0, known));
    this.running.set(alias, task);
    void task
      .finally(() => {
        if (this.running.get(alias) === task) this.running.delete(alias);
      })
      .catch(() => {});
    return task;
  }

  /** Return Biff's attachment alongside GitHub's unchanged IDs, permissions, and original coordinates. */
  async attach(repo: string, number: number, comments: GitHubComment[]): Promise<GitHubComment[]> {
    const discussion = await readDiscussion(this.storage, prAlias(repo, number));
    return comments.map((comment) => {
      const thread = discussion.threads.find(
        (entry) => entry.messages[0]?.published?.id === comment.id,
      );
      return thread?.attachment ? { ...comment, biffAttachment: thread.attachment } : comment;
    });
  }

  /**
   * Explicitly move a published thread inside Biff without editing GitHub's original coordinates.
   *
   * The expected attachment prevents a second tab from overwriting a location it has not seen.
   */
  async reanchor(
    repo: string,
    number: number,
    githubId: number,
    location: ReviewLine,
    head: string,
    base: string,
    expected: CommentAttachment,
  ): Promise<CommentAttachment> {
    const current = await this.github.pullRequest(repo, number);
    if (current.head.sha !== head || current.base.sha !== base)
      throw new Error("The PR changed. Refresh before choosing the thread's new location.");
    const anchored = anchorComment(await this.hunks(repo, base, head), { ...location, body: "" });
    if (!anchored.anchor) throw new Error("Choose a line inside a reviewable hunk.");
    const attachment = {
      ...location,
      endLine: location.line,
      commitId: head,
      baseCommitId: base,
      matched: true,
    };
    await updateDiscussion(this.storage, prAlias(repo, number), (discussion) => {
      const thread = discussion.threads.find(
        (entry) => entry.messages[0]?.published?.id === githubId,
      );
      if (!thread) throw new Error("Published thread not found in this review.");
      const existing = thread.attachment;
      if (
        !existing ||
        existing.path !== expected.path ||
        existing.side !== expected.side ||
        existing.line !== expected.line ||
        existing.commitId !== expected.commitId ||
        existing.baseCommitId !== expected.baseCommitId
      )
        throw new Error(
          "This thread's attachment changed in another tab. Reload before moving it.",
        );
      thread.anchor = {
        ...location,
        endLine: location.line,
        commitId: head,
        baseCommitId: base,
        excerpt: anchored.anchor!.text,
      };
      thread.hunk = anchored.anchor;
      thread.attachment = attachment;
    });
    return attachment;
  }

  /** Follow a standalone comment's hunk to the current head before posting it. */
  async prepareInlineComment(
    repo: string,
    number: number,
    commitId: string,
    comment: PendingComment,
  ): Promise<{ commitId: string; comment: PendingComment }> {
    const [translated] = await this.prepareComments(repo, number, {
      commitId,
      body: "",
      comments: [comment],
    });
    return { commitId: translated.commitId, comment: translated };
  }

  /** Check the reviewed head and, when the client supplies it, the base before posting line comments. */
  async prepareReview(
    repo: string,
    number: number,
    submission: ReviewSubmission,
  ): Promise<ReviewSubmission> {
    if (!submission.comments.length) return submission;
    const comments = await this.prepareComments(repo, number, submission);
    return { ...submission, comments };
  }

  /** Save new comments before reading the diff so a failed publication leaves a draft. */
  private async prepareComments(
    repo: string,
    number: number,
    draft: PendingReview | ReviewSubmission,
  ) {
    await this.savePendingReview(repo, number, draft, true);
    // The PR can move during the save. Read its head and base again, then reuse their immutable diff.
    const current = await this.github.pullRequest(repo, number);
    const head = current.head.sha;
    const base = current.base.sha;

    // A review event applies to the whole comparison, even if every individual hunk still matches.
    if (
      "event" in draft &&
      (head !== draft.commitId || (draft.baseCommitId && base !== draft.baseCommitId))
    )
      throw new Error(
        "The PR changed. Your comments are saved; review the latest changes before submitting.",
      );

    const discussion = await readDiscussion(this.storage, prAlias(repo, number));
    const hunks = await this.hunks(repo, base, head);
    return draft.comments.map((comment) => {
      const thread = discussion.threads.find((entry) => entry.id === comment.id);
      // The refresh can recover a missing hunk from the saved thread's original coordinates.
      const hunk = thread?.hunk ?? comment.anchor;
      const followed = hunk ? followComment(hunks, { ...comment, anchor: hunk }) : undefined;
      if (!followed)
        throw new Error(
          `Your comment on ${comment.path}:${comment.line} needs re-anchoring. It is still saved in Biff; select its new location before submitting.`,
        );
      return {
        ...followed,
        commitId: head,
        baseCommitId: base,
        needsReanchoring: false,
      };
    });
  }

  /**
   * Move the PR's thread attachments to its current comparison, when that comparison changed.
   *
   * It returns early when the head and base match the attachments' and the hunks are recorded. It
   * also records the comparison's hunks, unless the review's reconciliation job is doing that.
   * Each thread follows its hunk by content, not by line. A duplicated edit still needs its
   * selected text and coordinates to match. If the author keeps pushing during the sync, it starts over up
   * to twice, then throws.
   */
  private async sync(
    repo: string,
    number: number,
    supplied?: PullRequestDiff,
    attempt = 0,
    known?: PullRequest,
  ): Promise<void> {
    const alias = prAlias(repo, number);
    const discussion = await readDiscussion(this.storage, alias);
    // Without threads or hunks, there is usually nothing to update. But when Biff follows the reader's
    // completed review, record this comparison anyway: Biff flags new changes only against an earlier one.
    // A PR without a review yet has no logical hunks and no recorded comparison.
    const review = discussion.identity;
    if (
      !supplied &&
      !discussion.threads.length &&
      !(review && queryHasHunks(this.storage.db, review.id)) &&
      !queryFollowsReview(this.storage.db, alias)
    )
      return;
    const previous = review ? queryAttachmentHead(this.storage.db, review.id) : undefined;
    // Use the caller's copy of the PR when there is one. If Biff already saved that comparison, this returns
    // without a GitHub request.
    const pr = supplied?.pr ?? known ?? (await this.github.pullRequest(repo, number));
    if (
      review &&
      previous?.head === pr.head.sha &&
      previous.base === pr.base.sha &&
      attachmentsReady(discussion.threads, pr.head.sha, pr.base.sha) &&
      (this.jobClassifies(alias) ||
        !needsPrComparison(this.storage, review.id, pr.head.sha, pr.base.sha))
    )
      return;
    const comparison = await this.comparison(repo, pr.base.sha, pr.head.sha, supplied?.patch);
    const current = comparison.hunks;

    // Do all the slow reads before the check below. Classifying can download many files' sources, and an old
    // thread can need the diff it was written on.
    const needsHunks =
      !this.jobClassifies(alias) &&
      (!review || needsPrHunks(this.storage, review.id, pr.head.sha, pr.base.sha));
    const latestHunks = needsHunks
      ? await classifyPrHunks(this.sources, alias, { pr, patch: comparison.patch })
      : undefined;
    const changes: {
      id: string;
      original: string;
      hunk: ReviewThread["hunk"];
      attachment: NonNullable<ReviewThread["attachment"]>;
    }[] = [];
    for (const thread of discussion.threads) {
      if (thread.discarded && !thread.messages[0]?.published) continue;
      let hunk = thread.hunk;
      if (!hunk) {
        const original = thread.anchor;
        try {
          const source = original.baseCommitId
            ? await this.hunks(repo, original.baseCommitId, original.commitId)
            : original.commitId === pr.head.sha
              ? current
              : original.commitId
                ? await this.hunks(repo, pr.base.sha, original.commitId)
                : undefined;
          if (source)
            hunk = anchorComment(source, { ...original, body: "" }, original.endLine).anchor;
        } catch {
          /* Keep unavailable historical anchors visible and available for manual re-anchoring. */
        }
      }
      changes.push({
        id: thread.id,
        original: JSON.stringify(thread.anchor),
        hunk,
        attachment: threadAttachment(current, thread.anchor, hunk, pr.head.sha, pr.base.sha),
      });
    }

    // The author may have pushed since the caller read `pr`, or during the reads above. I.e. the inbox reads
    // many PRs at once, then syncs three at a time, so the last PR waits for its sync.
    //
    // Check before the first save. `recordPullRequest` orders the PR's heads by when Biff first records them,
    // so recording an outdated head now would make it look newer than the current one.
    const latest = await this.github.pullRequest(repo, number);
    if (latest.head.sha !== pr.head.sha || latest.base.sha !== pr.base.sha) {
      if (attempt < 2) return this.sync(repo, number, undefined, attempt + 1, latest);
      throw new Error(
        "The PR kept changing during attachment sync. Your comments are saved; refresh to retry.",
      );
    }
    const identity = await recordPullRequest(
      this.storage,
      alias,
      [pr.head.sha],
      latest.state === "closed",
      pr.head.sha,
    );
    // A job that started during the reads above records the hunks itself.
    if (latestHunks && !this.jobClassifies(alias))
      await recordLatestHunks(
        this.storage,
        identity.id,
        latestHunks,
        pr.head.sha,
        "pr",
        // `latest` just confirmed that this diff is current, so it's safe to take the generation only now.
        beginHunkGeneration(this.storage, identity.id, "pr"),
        pr.base.sha,
        this.viewer,
      );
    await updateDiscussion(this.storage, alias, (value) => {
      for (const change of changes) {
        const thread = value.threads.find((entry) => entry.id === change.id);
        if (!thread || JSON.stringify(thread.anchor) !== change.original) continue;
        thread.hunk ??= change.hunk;
        thread.attachment = change.attachment;
      }
    });
    await this.storage.serialize("review", async () => {
      // Local linking can retire the captured identity while GitHub reads are pending.
      // Resolve the alias inside the write queue so the cursor follows the surviving review.
      const identity = queryReviewByAlias(this.storage.db, alias)!;
      upsertAttachmentHead(this.storage.db, identity.id, pr.head.sha, pr.base.sha);
    });
    // Tell open tabs about the push, so they can offer the new diff. `updateDiscussion` tells them
    // only when a thread changed, and this PR may have no threads. Skip the first sync, because Biff
    // has no earlier head or base to compare.
    if (previous && (previous.head !== pr.head.sha || previous.base !== pr.base.sha))
      notifyDiscussion(this.storage);
  }

  /**
   * Whether a running reconciliation job will classify and record the PR's hunks, so `sync` shouldn't.
   *
   * `pr.openDiff` starts the job. The job first moves the threads through `refresh`, then classifies the
   * hunks.
   */
  private jobClassifies(alias: string): boolean {
    return reviewReconciliation(this.storage, alias)?.state === "running";
  }

  /** The hunks between two commits, from the cache when Biff has already read that comparison. */
  async hunks(repo: string, base: string, head: string): Promise<CommentHunks> {
    return (await this.comparison(repo, base, head)).hunks;
  }

  /** Cache immutable comparisons, not the PR overview, which changes; failed reads remain retryable. */
  private comparison(
    repo: string,
    base: string,
    head: string,
    patch?: string,
  ): Promise<{ patch: string; hunks: CommentHunks }> {
    const key = `${repo.toLowerCase()}:${base}:${head}`;
    let pending = this.patches.get(key);
    if (!pending) {
      pending = (
        patch === undefined ? this.github.patch(repo, base, head) : Promise.resolve(patch)
      ).then(async (patch) => ({ patch, hunks: await commentHunks(patch) }));
      this.patches.set(key, pending);
      void pending.catch(() => this.patches.delete(key));
      // Comparisons are immutable, but a long-running service should not retain every historical diff.
      if (this.patches.size > 30) this.patches.delete(this.patches.keys().next().value!);
    }
    return pending;
  }
}

/** Unmatched attachments are also a completed sync result; they remain visible without repeated diff downloads. */
function attachmentsReady(threads: ReviewThread[], head: string, base: string): boolean {
  return threads.every(
    (thread) =>
      (thread.discarded && !thread.messages[0]?.published) ||
      (thread.attachment?.commitId === head && thread.attachment.baseCommitId === base),
  );
}
