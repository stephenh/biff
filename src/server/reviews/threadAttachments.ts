import { savePendingReview, readPendingReview } from "./pendingReviews";
import { notifyDiscussion, updateDiscussion, readDiscussion } from "./reviewThreads";
import { beginHunkGeneration } from "./hunkGenerations";
import { queryHasHunks } from "../stores/logicalHunkStore";
import { queryFollowsReview } from "../stores/prUserStateStore";
import { queryAttachmentHead, upsertAttachmentHead } from "../stores/threadAttachmentHeadStore";
import { queryReviewByAlias } from "../stores/reviewStore";
import { recordPullRequest, findOrCreateReview } from "./reviews";
import {
  anchorComment,
  commentHunks,
  followComment,
  threadAttachment,
  type CommentHunks,
} from "../../shared/reviews/commentHunks";
import type { CommentAttachment, GitHubComment } from "../../shared/reviews/githubComments";
import type {
  PendingComment,
  PendingReview,
  ReviewSubmission,
} from "../../shared/reviews/pendingReviews";
import type { PullRequest, PullRequestDiff } from "../../shared/prs/prs";
import type { ReviewLine, ReviewThread } from "../../shared/reviews/reviewThreads";
import type { GitHubClient, GitHubPatch } from "../github/githubClient";
import type { Storage } from "../database/storage";
import { storeOverview } from "../prs/prs";
import { queryPullRequestOverview } from "../stores/prStore";
import { needsPrHunks, readSavedPatch, recordPrHunks } from "./reconciliation";
import { reviewReconciliation, waitForReviewState } from "./reconciliationJobs";
import type { PullRequestRef, ReviewId } from "../../shared/reviews/reviews";
import { prAlias } from "../../shared/reviews/reviewAliases";
import { errorMessage } from "../../shared/errors";

/** The comparison that `sync` moved a PR's threads to, and its diff if `sync` downloaded it. */
interface MovedThreads {
  pr: PullRequest;
  diff?: GitHubPatch;
}

/** Move Biff attachments independently of GitHub's immutable publication coordinates. */
export class ThreadSync {
  /** The last call of each kind for each PR, such as `move:example/repo/1`; see `inOrder`. */
  private running = new Map<string, Promise<unknown>>();

  constructor(
    private storage: Storage,
    private viewer: string,
    private github: Pick<
      GitHubClient,
      "pullRequest" | "patch" | "commits" | "comparison" | "contents"
    >,
  ) {}

  /**
   * Read the pending review after its draft comments have moved to the current comparison.
   *
   * It asks GitHub only when Biff knows of a head or base that it hasn't moved the comments to yet. If
   * that fails, it returns the comments where they were; the page's refresh reports the error and retries.
   * The page shows no code until this answers, so it doesn't wait for a sync that is classifying hunks.
   */
  async pendingReview(
    pr: PullRequestRef,
    findOrCreateReviewId: () => Promise<ReviewId>,
  ): Promise<PendingReview> {
    const alias = prAlias(pr.repo, pr.number);
    await waitForReviewState(this.storage, alias);
    // Reconciliation moves threads before it classifies hunks. If it's still classifying,
    // the draft locations are ready and another refresh would repeat the move.
    if (reviewReconciliation(this.storage, alias)?.state !== "running") {
      const known = queryPullRequestOverview(this.storage.db, alias);
      await this.moveThreads(pr.repo, pr.number, undefined, known).catch((cause) => {
        console.warn("Could not move the pending review's comments:", errorMessage(cause));
      });
    }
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
   * Move the PR's threads to its current comparison, then save that comparison's hunks.
   *
   * Pass `known` when the caller just read the PR. Then `sync` makes no request for an unchanged comparison,
   * and one fewer for a new one. An outdated `known` is safe, because `sync` reads the PR again before it
   * saves anything. Without `known` or `review`, `sync` reads the PR first.
   */
  async refresh(
    repo: string,
    number: number,
    review?: PullRequestDiff & GitHubPatch,
    known?: PullRequest,
  ): Promise<void> {
    let moved = await this.moveThreads(repo, number, review, known);
    for (let attempt = 0; moved && attempt < 3; attempt++) {
      const { pr, diff } = moved;
      const saved = await this.inOrder(`save:${prAlias(repo, number)}`, () =>
        this.saveHunks(repo, number, pr, diff),
      );
      if (saved) return;
      // The author may have pushed while Biff classified the hunks, so follow the push now. If the PR is
      // still at the same commits, trying again wouldn't help. I.e. GitHub truncated the diff.
      moved = await this.moveThreads(repo, number);
      if (moved?.pr.head.sha === pr.head.sha && moved.pr.base.sha === pr.base.sha) return;
    }
  }

  /** Move the PR's threads to its current comparison, without waiting for its hunks; see `sync`. */
  private moveThreads(
    repo: string,
    number: number,
    review?: PullRequestDiff & GitHubPatch,
    known?: PullRequest,
  ): Promise<MovedThreads | undefined> {
    return this.inOrder(`move:${prAlias(repo, number)}`, () =>
      this.sync(repo, number, review, 0, known),
    );
  }

  /**
   * Run `work` after the earlier calls with the same key end, even if they fail.
   *
   * I.e. if the author pushes during one sync of a PR, the next call still syncs the new head.
   */
  private inOrder<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.running.get(key) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(work);
    this.running.set(key, task);
    void task
      .finally(() => {
        if (this.running.get(key) === task) this.running.delete(key);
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
    const anchored = anchorComment(await this.hunks(repo, number, base, head), {
      ...location,
      body: "",
    });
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
    const hunks = await this.hunks(repo, number, base, head);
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
   * Save the PR's commits, and move its thread attachments to the current comparison.
   *
   * It saves nothing when the head and base match the attachments' and the commits are saved. It returns
   * the comparison whose hunks `saveHunks` should save, or undefined for a finished PR that Biff skips.
   * Each thread follows its hunk by content, not by line. A duplicated edit still needs its
   * selected text and coordinates to match. If the author keeps pushing during the sync, it starts over up
   * to twice, then throws.
   */
  private async sync(
    repo: string,
    number: number,
    supplied?: PullRequestDiff & GitHubPatch,
    attempt = 0,
    known?: PullRequest,
  ): Promise<MovedThreads | undefined> {
    const alias = prAlias(repo, number);
    const discussion = await readDiscussion(this.storage, alias);
    // Save every open PR's diff, so the reader can open it without waiting for GitHub. The inbox also
    // reads finished PRs, and the reader rarely opens those. So skip one without threads or hunks,
    // unless Biff follows the reader's completed review: it flags new changes only against an
    // earlier comparison.
    const review = discussion.identity;
    if (
      known?.state === "closed" &&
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
      queryPullRequestOverview(this.storage.db, alias)?.savedCommits
    )
      return { pr };
    const diff = supplied ?? (await this.github.patch(repo, pr.base.sha, pr.head.sha));
    const current = await commentHunks(diff.patch);

    // Do all the slow reads before the check below. An old thread can need the diff it was written on.
    const commits = supplied?.commits ?? (await this.github.commits(repo, number));
    // Several imported GitHub threads can come from the same commit, so read each diff once.
    const originals = new Map<string, Promise<CommentHunks>>();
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
          const { commitId, baseCommitId } = original;
          let source: CommentHunks | undefined;
          if (commitId === pr.head.sha && (baseCommitId ?? pr.base.sha) === pr.base.sha)
            source = current;
          else if (commitId) {
            const base = baseCommitId ?? pr.base.sha;
            const key = `${base}...${commitId}`;
            let request = originals.get(key);
            if (!request) originals.set(key, (request = this.hunks(repo, number, base, commitId)));
            source = await request;
          }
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
    await recordPullRequest(
      this.storage,
      alias,
      commits.map((commit) => commit.sha),
      latest.state === "closed",
      pr.head.sha,
    );
    // `openDiff` reads the commits with the saved hunks, and `saveHunks` runs after this.
    await this.storage.serialize("review", async () =>
      this.storage.db.transaction(() =>
        storeOverview(this.storage.db, repo, { ...latest, savedCommits: commits }),
      )(),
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
    return { pr, diff };
  }

  /**
   * Classify and save the hunks of a comparison, unless Biff already has them.
   *
   * It can download many files' sources, so nothing that the reader waits for should wait for it. It leaves
   * the hunks to the review's reconciliation job when one is running: `pr.openDiff` starts that job, which
   * calls `refresh` and then classifies the hunks itself.
   *
   * It returns false when it couldn't save them; see `recordPrHunks`. I.e. the author pushed meanwhile.
   */
  private async saveHunks(
    repo: string,
    number: number,
    pr: PullRequest,
    diff?: GitHubPatch,
  ): Promise<boolean> {
    const alias = prAlias(repo, number);
    const review = queryReviewByAlias(this.storage.db, alias);
    if (
      !review ||
      reviewReconciliation(this.storage, alias)?.state === "running" ||
      !needsPrHunks(this.storage, review.id, pr.head.sha, pr.base.sha)
    )
      return true;
    const token = beginHunkGeneration(this.storage, review.id, "pr");
    const { patch, files } = diff ?? (await this.github.patch(repo, pr.base.sha, pr.head.sha));
    return recordPrHunks(
      this.storage,
      this.github,
      alias,
      this.viewer,
      { pr, commit: "all", patch, files },
      token,
    );
  }

  /** The PR's hunks between two commits, from SQLite when Biff saved that comparison, or from GitHub. */
  async hunks(repo: string, number: number, base: string, head: string): Promise<CommentHunks> {
    const review = queryReviewByAlias(this.storage.db, prAlias(repo, number));
    const saved = review && readSavedPatch(this.storage, review.id, head, base);
    return commentHunks((saved ?? (await this.github.patch(repo, base, head))).patch);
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
