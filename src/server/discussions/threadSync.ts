import { savePendingReview, readPendingReview } from "./pendingReviews";
import { updateDiscussion, readDiscussion } from "./discussionThreads";
import { needsPrComparison } from "../progress/logicalHunks";
import { beginHunkGeneration } from "../progress/hunkGenerations";
import { queryHasHunks } from "../progress/hunkStore";
import { queryFollowsReview } from "../inbox/inboxStore";
import { queryAttachmentHead, upsertAttachmentHead } from "./anchorStore";
import { queryReviewByAlias } from "../reviews/reviewStore";
import { recordPullRequest, findOrCreateReview } from "../reviews/reviews";
import {
  anchorComment,
  commentHunks,
  followComment,
  threadAttachment,
  type CommentHunks,
} from "../../shared/discussions/commentHunks";
import type { CommentAttachment, GitHubComment } from "../../shared/discussions/githubComments";
import type { PendingComment, PendingReview } from "../../shared/discussions/pendingReview";
import type { PullRequestDiff } from "../../shared/pullRequests/pullRequests";
import type { ReviewLine, ReviewThread } from "../../shared/discussions/discussion";
import type { GitHubClient } from "../github/githubClient";
import type { FileSources } from "../pullRequests/fileSources";
import type { Storage } from "../database/storage";
import { recordPrHunks } from "../progress/recordPrHunks";
import { reviewReconciliation } from "../reviews/reconciliationJobs";
import { prAlias } from "../../shared/reviewAlias";
import { errorMessage } from "../../shared/errors";
import type { ManagedWorkingCopies } from "../workingCopies/managedWorkingCopies";

/** Move Biff attachments independently of GitHub's immutable publication coordinates. */
export class ThreadSync {
  private running = new Map<string, Promise<void>>();
  private patches = new Map<string, Promise<{ patch: string; hunks: CommentHunks }>>();

  constructor(
    private storage: Storage,
    private viewer: string,
    private github: Pick<GitHubClient, "pullRequest" | "patch">,
    private sources: Pick<FileSources, "contents">,
    private managedWorkingCopies: ManagedWorkingCopies,
  ) {}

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

  /** Queue polling and open-PR work per PR; a later head always gets a fresh pass after earlier work. */
  refresh(
    repo: string,
    number: number,
    review?: PullRequestDiff,
    known?: { head: string; base: string },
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

  /** Translate a pinned review immediately before publication; changed or ambiguous edits remain unsent. */
  async submission(
    repo: string,
    number: number,
    pendingReview: PendingReview,
    current: PullRequestDiff,
  ): Promise<PendingComment[]> {
    const discussion = await readDiscussion(this.storage, prAlias(repo, number));
    const hunks = await this.hunks(repo, current.pr.base.sha, current.pr.head.sha, current.patch);
    return pendingReview.comments.map((comment) => {
      const thread = discussion.threads.find((entry) => entry.id === comment.id);
      const hunk = thread?.hunk ?? comment.anchor;
      const followed = hunk ? followComment(hunks, { ...comment, anchor: hunk }) : undefined;
      if (!followed)
        throw new Error(
          `Your comment on ${comment.path}:${comment.line} needs re-anchoring. It is still saved in Biff; select its new location before submitting.`,
        );
      return {
        ...followed,
        commitId: current.pr.head.sha,
        baseCommitId: current.pr.base.sha,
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
   * selected text and coordinates to match. Before saving, it reads the head again, and starts
   * over, up to twice, when the PR moved meanwhile.
   */
  private async sync(
    repo: string,
    number: number,
    supplied?: PullRequestDiff,
    attempt = 0,
    known?: { head: string; base: string },
  ): Promise<void> {
    const alias = prAlias(repo, number);
    let discussion = await readDiscussion(this.storage, alias);
    // The foreground review job owns classification. Attachments can be prepared
    // independently, without waiting for every file's import source.
    const managed = reviewReconciliation(this.storage, alias)?.state === "running";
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
    // The queue already fetched both SHAs in its batched GraphQL query. Unchanged
    // comparisons need neither another metadata request nor another diff download.
    if (
      known &&
      review &&
      previous?.head === known.head &&
      previous.base === known.base &&
      attachmentsReady(discussion.threads, known.head, known.base) &&
      !needsPrComparison(this.storage, review.id, known.head, known.base)
    )
      return;
    const readStarted = performance.now();
    const pr = supplied?.pr ?? (await this.github.pullRequest(repo, number));
    // openDiff already reported the supplied diff's head. If sync waits in the queue,
    // reporting that head with a fresh timestamp could remove a newer checkout.
    if (!supplied) this.managedWorkingCopies.observeHead(alias, pr.head.sha, readStarted);
    if (
      review &&
      previous?.head === pr.head.sha &&
      previous.base === pr.base.sha &&
      attachmentsReady(discussion.threads, pr.head.sha, pr.base.sha) &&
      (managed || !needsPrComparison(this.storage, review.id, pr.head.sha, pr.base.sha))
    )
      return;
    await recordPullRequest(this.storage, alias, [pr.head.sha], pr.state === "closed", pr.head.sha);
    // recordPullRequest created the review if it was missing, so this read has an identity.
    discussion = await readDiscussion(this.storage, alias);
    const reconciliation = managed
      ? undefined
      : beginHunkGeneration(this.storage, discussion.identity!.id, "pr");
    const comparison = await this.comparison(repo, pr.base.sha, pr.head.sha, supplied?.patch);
    const current = comparison.hunks;
    if (reconciliation)
      await recordPrHunks(
        this.storage,
        this.github,
        this.sources,
        alias,
        this.viewer,
        { pr, patch: comparison.patch, commit: supplied?.commit ?? "all" },
        reconciliation,
      );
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
    const latest = await this.github.pullRequest(repo, number);
    if (latest.head.sha !== pr.head.sha || latest.base.sha !== pr.base.sha) {
      if (attempt < 2) return this.sync(repo, number, undefined, attempt + 1);
      throw new Error(
        "The PR kept changing during attachment sync. Your comments are saved; refresh to retry.",
      );
    }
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
  }

  /** Historical comment anchors share the current comparison's immutable patch cache. */
  private async hunks(
    repo: string,
    base: string,
    head: string,
    patch?: string,
  ): Promise<CommentHunks> {
    return (await this.comparison(repo, base, head, patch)).hunks;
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
