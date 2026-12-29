import {
  editedBody,
  findByMarker,
  findReviewByComments,
  markedInlineBody,
  overviewAndStatus,
  publicationMarker,
  stripPublicationMarker,
  type CommentKind,
  type Comparison,
  type DiffContents,
  type GitHubClient,
  type GitHubThread,
  type InlinePendingComment,
  type ThreadResolution,
} from "../../src/server/github/githubClient";
import type { StackPullRequest } from "../../src/server/pullRequests/prStack";
import type { ThreadSync } from "../../src/server/discussions/threadSync";
import type {
  InboxTab,
  PullEvent,
  PullRequestRead,
  TrackedPullRequest,
} from "../../src/shared/inbox/inbox";
import { parsePrAlias, prAlias } from "../../src/shared/reviewAlias";
import type {
  Commit,
  FailedCheck,
  MentionUser,
  PullRequest,
  PullRequestDiff,
  PullRequestStatus,
  PullRequestSummary,
} from "../../src/shared/pullRequests/pullRequests";
import type { Conversation, GitHubComment } from "../../src/shared/discussions/githubComments";
import type { ReviewSubmission } from "../../src/shared/discussions/pendingReview";

/** Skip attachment updates in tests that don't need a diff. */
export const idleThreadSync: Pick<ThreadSync, "refresh"> = { refresh: async () => {} };

/**
 * A PR's status and discussion as tests describe them.
 *
 * GitHub reports the status fields through discovery, and the discussion through the conversation.
 * A test may give the whole `conversation`; otherwise `events` and `approvers` describe it.
 */
export interface FakeActivity extends PullRequestStatus {
  events: PullEvent[];
  conversation?: Conversation;
}

/** One PR as the fake GitHub knows it. */
export interface FakePullRequest {
  /** Held by reference, so a test can edit the PR between refreshes, as someone would on GitHub. */
  summary: PullRequestSummary;
  activity: FakeActivity;
  state: TrackedPullRequest["state"];
  closedAt?: string | null;
  /** Whether GitHub's searches find this PR while it is open. A PR opened only by URL is not. */
  discoverable: boolean;
  /** The tab a tracked-PR lookup reports for this PR. */
  tab: InboxTab;
  /** The PR's whole diff, from `base` to `activity.head`, unless `comparisons` has that pair. */
  patch: string;
  /**
   * Diffs between other commits, by `base...head`, such as the PR's diff at an earlier head.
   *
   * I.e. `{ [`${base}...${first}`]: patch }` still serves the first head's diff after a push.
   */
  comparisons: Record<string, string>;
  /** When GitHub last requested the viewer's review, while `activity.reviewRequested` is true. */
  requestedAt?: number;
  /** The base branch's SHA. The head's SHA is `activity.head`. */
  base: string;
  /** Where the head forked from the base; the base itself unless the base branch moved on. */
  mergeBase?: string;
  body: string;
  headRef: string;
  baseRef: string;
  /** How many files GitHub says the PR changes; undefined when GitHub didn't say. */
  changedFiles?: number;
  /** The PR's commits, oldest first. The last one is normally `activity.head`. */
  commits: Commit[];
  /** Each single commit's diff, by SHA. */
  commitPatches: Record<string, string>;
  /** File text at each commit, by SHA and then path. A missing path doesn't exist at that commit. */
  files: Record<string, Record<string, string>>;
  /**
   * Comments and reviews written through the fake, which follow the ones `activity` describes.
   *
   * General comments are in `comments`, line comments and replies in `inline`.
   */
  published: Conversation;
  /** Review threads, each rooted at one inline comment. Posting a line comment adds one. */
  threads: GitHubThread[];
  /** GitHub's Viewed checkbox for each path the viewer marked or unmarked. */
  viewed: Record<string, boolean>;
  failedChecks: FailedCheck[];
}

/** `FakeGitHub.open`'s options: the PR's head, title and author, and any other PR field. */
export interface FakePullRequestOptions extends Partial<
  Omit<FakePullRequest, "summary" | "activity">
> {
  head?: string;
  title?: string;
  author?: string;
}

/**
 * GitHub as a stateful fake, for tests.
 *
 * It keeps PRs, their commits, diffs and files, comments, reviews, threads, review requests and
 * the viewer as state. Reads answer from that state and writes change it, so a test asserts what
 * GitHub ends up holding. It checks what the real client checks before a write: the PR's head,
 * the comment's author and the viewer's thread permissions. A test that needs a held or failing
 * request uses `hold` or `fail`.
 */
export class FakeGitHub implements GitHubClient {
  readonly pullRequests: FakePullRequest[] = [];
  /** The authenticated user's login. */
  login = "reviewer";
  /**
   * GitHub's mention suggestions, by lowercase repository.
   *
   * Reading the list of a repository that has none fails, as it does for an unavailable repository.
   */
  users: Record<string, MentionUser[]> = {};
  /** Screenshots by GitHub's attachment ID. PR descriptions and comments link to them. */
  attachments: Record<string, { contentType: string; body: string }> = {};
  /** GitHub's clock, which dates review requests and their removal; tests share theirs with the inbox. */
  now: () => number = Date.now;
  /** Reads file text that no PR's `files` holds, for tests backed by a real repository. */
  readFile?: (sha: string, path: string) => Promise<string | undefined>;
  /** Each approver's review ID, by lowercase login, so an approval keeps one ID across refreshes. */
  private approvals = new Map<string, number>();
  /**
   * The next ID for a comment or review the fake creates.
   *
   * It starts well above the IDs tests choose; a test that only publishes may set it to 1.
   */
  nextId = 100_000;
  /** The holds and failures from `hold` and `fail`, which a call to their method waits on first. */
  private faults = new Set<Fault>();
  /** Methods whose calls already check `faults`. */
  private intercepted = new Set<GitHubMethod>();

  /**
   * Make calls to `method` wait until `release` runs, then answer as usual.
   *
   * `argument` limits it to calls that pass that value, such as one file's path to `contents`.
   * I.e. `github.hold("contents", "second.ts")` keeps the server classifying `second.ts`.
   */
  hold(method: GitHubMethod, argument?: string | number): { release(): void } {
    const released = Promise.withResolvers<void>();
    const fault: Fault = { method, argument, before: () => released.promise };
    this.addFault(fault);
    return {
      release: () => {
        this.faults.delete(fault);
        released.resolve();
      },
    };
  }

  /**
   * Make calls to `method` fail with `message` until `stop` runs, as when GitHub is unavailable.
   *
   * `argument` limits it to calls that pass that value, as in `hold`.
   */
  fail(method: GitHubMethod, message: string, argument?: string | number): { stop(): void } {
    const fault: Fault = {
      method,
      argument,
      before: async () => {
        throw new Error(message);
      },
    };
    this.addFault(fault);
    return { stop: () => this.faults.delete(fault) };
  }

  /**
   * Add a PR. By default it is open, discoverable, and reported as a requested review.
   *
   * I.e. `github.add(row, activity, { state: "MERGED", discoverable: false })` is a merged PR that
   * only a tracked-PR lookup finds.
   */
  add(
    summary: PullRequestSummary,
    activity: FakeActivity,
    options: Partial<Omit<FakePullRequest, "summary" | "activity">> = {},
  ): FakePullRequest {
    const pr: FakePullRequest = {
      summary,
      activity,
      state: "OPEN",
      discoverable: true,
      tab: "requested",
      patch: "",
      comparisons: {},
      base: "0".repeat(40),
      body: "",
      headRef: `pr-${summary.number}`,
      baseRef: "main",
      commits: [commitAt(activity.head)],
      commitPatches: {},
      files: {},
      published: { comments: [], inline: [], reviews: [] },
      threads: [],
      viewed: {},
      failedChecks: [],
      ...options,
    };
    this.pullRequests.push(pr);
    return pr;
  }

  /**
   * Add an open PR by alias, with a default summary and status for tests that don't care about them.
   *
   * I.e. `github.open("example/project/12", { head, base })` is PR 12 by `author`, titled "PR 12".
   */
  open(alias: string, options: FakePullRequestOptions = {}): FakePullRequest {
    const { repo, number } = parsePrAlias(alias);
    const { head = "a".repeat(40), title, author, ...rest } = options;
    return this.add(
      {
        number,
        title: title ?? `PR ${number}`,
        url: `https://github.com/${repo}/pull/${number}`,
        repository: { nameWithOwner: repo },
        author: { login: author ?? "author" },
        isDraft: false,
        updatedAt: "2026-01-01T00:00:00Z",
      },
      { head, reviewDecision: "REVIEW_REQUIRED", checks: "Passing", events: [] },
      { commits: [commitAt(head)], ...rest },
    );
  }

  /** The PR an alias names, such as `example/repo/1`, for a test to inspect or change. */
  pr(alias: string): FakePullRequest {
    return this.find(alias);
  }

  async viewer(): Promise<string> {
    return this.login;
  }

  async mentionableUsers(repo: string): Promise<MentionUser[]> {
    const users = this.users[repo.toLowerCase()];
    if (!users) throw new Error("Repository is unavailable");
    return structuredClone(users);
  }

  /** A screenshot from `attachments`. For any other ID, GitHub answers 404. */
  async attachment(id: string): Promise<Response> {
    const file = this.attachments[id];
    if (!file) throw new Error("GitHub attachment failed (404)");
    return new Response(file.body, { headers: { "content-type": file.contentType } });
  }

  /**
   * The open, discoverable PRs for a tab.
   *
   * Needs Review finds only the PRs that still request the viewer's review.
   */
  async searchPullRequests(tab: InboxTab): Promise<PullRequestRead[]> {
    return this.pullRequests
      .filter(
        (pr) =>
          pr.state === "OPEN" &&
          pr.discoverable &&
          (tab !== "requested" || pr.activity.reviewRequested),
      )
      .map((pr) => ({ pr: structuredClone(pr.summary), status: this.statusOf(pr) }));
  }

  /** Known PRs by alias; like GitHub, a missing PR fails the whole batch. */
  async trackedPullRequests(aliases: string[]): Promise<TrackedPullRequest[]> {
    return aliases.map((alias) => {
      const pr = this.find(alias, `Could not refresh tracked PR ${alias}`);
      return {
        pr: structuredClone(pr.summary),
        status: this.statusOf(pr),
        state: pr.state,
        ...(pr.closedAt === undefined ? {} : { closedAt: pr.closedAt }),
        // GitHub closes a PR when it merges it, so both times match.
        ...(pr.state === "MERGED" && pr.closedAt !== undefined ? { mergedAt: pr.closedAt } : {}),
        tab: pr.tab,
      };
    });
  }

  async pullRequest(repo: string, number: number): Promise<PullRequest> {
    return metadata(this.find(prAlias(repo, number)));
  }

  async status(repo: string, number: number): Promise<PullRequestStatus> {
    return this.statusOf(this.find(prAlias(repo, number)));
  }

  overviewAndStatus = overviewAndStatus;

  async failedChecks(repo: string, number: number): Promise<FailedCheck[]> {
    return structuredClone(this.find(prAlias(repo, number)).failedChecks);
  }

  /** Every open PR in the repository, with its branches, as a stack lookup reads them. */
  async openPullRequests(repo: string): Promise<StackPullRequest[]> {
    return this.pullRequests
      .filter(
        (pr) =>
          pr.state === "OPEN" &&
          pr.summary.repository.nameWithOwner.toLowerCase() === repo.toLowerCase(),
      )
      .map((pr) => {
        const full = { full_name: pr.summary.repository.nameWithOwner };
        return {
          number: pr.summary.number,
          title: pr.summary.title,
          base: { ref: pr.baseRef, sha: pr.base, repo: full },
          head: { ref: pr.headRef, sha: pr.activity.head, repo: full },
        };
      });
  }

  /**
   * The PR's conversation as GitHub's comment, review and thread reads return it.
   *
   * Tests describe it as `activity.conversation`, or as `activity.events` and `activity.approvers`:
   * each reply becomes a comment, each review event a COMMENTED review, and each approver an
   * APPROVED review. I.e. a reply `inline:2` in thread `inline:1` is inline comment 2 replying to 1.
   * The comments and reviews the fake published come after those. Like the real client, it keeps
   * the inline comments' hidden markers.
   */
  async conversation(repo: string, number: number): Promise<Conversation> {
    const pr = this.find(prAlias(repo, number));
    const conversation = this.allComments(pr);
    return structuredClone({
      comments: conversation.comments.map(stripPublicationMarker),
      inline: conversation.inline.map((comment) => {
        const root = comment.in_reply_to_id ?? comment.id;
        const thread = pr.threads.find((entry) => entry.comments.nodes[0]?.databaseId === root);
        return thread ? { ...comment, reviewThread: threadResolution(thread) } : comment;
      }),
      reviews: conversation.reviews.map(stripPublicationMarker),
      viewer: this.login,
    });
  }

  async inlineComments(repo: string, number: number): Promise<GitHubComment[]> {
    return structuredClone(this.allComments(this.find(prAlias(repo, number))).inline);
  }

  async reviewThreads(repo: string, number: number): Promise<GitHubThread[]> {
    return structuredClone(this.find(prAlias(repo, number)).threads);
  }

  /** The PR, its commits, and the whole diff or one commit's diff. */
  async pullRequestDiff(repo: string, number: number, commit: string): Promise<PullRequestDiff> {
    const overview = await this.pullRequest(repo, number);
    const pr = this.find(prAlias(repo, number));
    if (commit !== "all" && !pr.commits.some((entry) => entry.sha === commit))
      throw new Error("That commit is not in this PR. Refresh the commit list.");
    const patch = commit === "all" ? currentDiff(pr) : (pr.commitPatches[commit] ?? "");
    return { pr: overview, commits: structuredClone(pr.commits), patch, commit };
  }

  /** The diff between two commits: one of a PR's `comparisons`, or its current diff. */
  async patch(repo: string, base: string, head: string): Promise<string> {
    const prs = this.pullRequests.filter(
      (entry) => entry.summary.repository.nameWithOwner.toLowerCase() === repo.toLowerCase(),
    );
    const diff =
      prs.map((pr) => pr.comparisons[`${base}...${head}`]).find((text) => text !== undefined) ??
      prs.find((pr) => pr.base === base && pr.activity.head === head)?.patch;
    if (diff === undefined)
      throw new Error(`Read GitHub compare ${base}...${head}: gh: Not Found (HTTP 404)`);
    return diff;
  }

  /** The PR's diff at `head`, which fails if the PR has moved on, as `GhClient.verifiedPrDiff` does. */
  async verifiedPrDiff(
    repo: string,
    number: number,
    head: string,
  ): Promise<{ patch: string; commits: string[] }> {
    const pr = this.find(prAlias(repo, number));
    if (pr.activity.head !== head)
      throw new Error("PR changed while refreshing follow-ups; retrying on the next refresh");
    return { patch: currentDiff(pr), commits: pr.commits.map((commit) => commit.sha) };
  }

  /** A copy of the PR's commits, oldest first. */
  async commits(repo: string, number: number): Promise<Commit[]> {
    return structuredClone(this.find(prAlias(repo, number)).commits);
  }

  /** The merge base of the PR at `head`: its `mergeBase`, or else its base. */
  async mergeBase(repo: string, base: string, head: string): Promise<string> {
    const pr = this.pullRequests.find(
      (entry) =>
        entry.summary.repository.nameWithOwner.toLowerCase() === repo.toLowerCase() &&
        entry.activity.head === head,
    );
    return pr?.mergeBase ?? pr?.base ?? base;
  }

  /**
   * The old side of a diff, and a blob for each file the PR holds at `head`.
   *
   * The old side is the head's parent commit for a single-commit diff, and otherwise the merge
   * base. A file's blob is a hash of its text, so unchanged text keeps its blob across pushes.
   */
  async comparison(repo: string, head: string, base: string, single: boolean): Promise<Comparison> {
    if (!/^[a-f0-9]{40}$/.test(head) || !/^[a-f0-9]{40}$/.test(base))
      throw new Error("Invalid commit");
    const pr = this.pullRequestWithCommit(repo, head);
    // A single commit's old side is its parent: the commit before it in the PR.
    const index = pr?.commits.findIndex((commit) => commit.sha === head) ?? -1;
    // A PR's merge base differs from its base only after the base branch moved on.
    const before = single
      ? pr?.commits[index - 1]?.sha
      : pr?.base === base
        ? (pr.mergeBase ?? base)
        : base;
    if (!before) throw new Error("No parent for this commit");
    const blobs = Object.fromEntries(
      Object.entries(pr?.files[head] ?? {}).map(([path, text]) => [
        path,
        `modified:${new Bun.CryptoHasher("sha1").update(text).digest("hex")}`,
      ]),
    );
    return { before, blobs };
  }

  /**
   * The old and new files of one file in a diff, from `files`.
   *
   * The old side is the head's parent commit for a single-commit diff, and otherwise the merge
   * base, as GitHub compares a PR. Text comes from `files`, then from `readFile`.
   */
  async contents(
    repo: string,
    head: string,
    base: string,
    path: string,
    oldPath: string,
    single: boolean,
  ): Promise<DiffContents> {
    const before = (await this.comparison(repo, head, base, single)).before;
    const pr = this.pullRequestWithCommit(repo, head);
    const oldContents = pr?.files[before]?.[oldPath] ?? (await this.readFile?.(before, oldPath));
    const newContents = pr?.files[head]?.[path] ?? (await this.readFile?.(head, path));
    if (oldContents === undefined && newContents === undefined)
      throw new Error("File not found on either side of this diff");
    return {
      oldFile: { name: oldPath, contents: oldContents ?? "" },
      newFile: { name: path, contents: newContents ?? "" },
    };
  }

  /** Add a general comment, or a reply to an inline thread's root. */
  async postComment(
    repo: string,
    number: number,
    body: string,
    options: { replyTo?: number; submissionId?: string } = {},
  ): Promise<GitHubComment> {
    const pr = this.find(prAlias(repo, number));
    const text = withMarker(body, options.submissionId);
    if (options.replyTo === undefined) {
      const comment = this.comment(pr, text, "issuecomment");
      pr.published.comments.push(comment);
      return structuredClone(comment);
    }
    const root = this.allComments(pr).inline.find((entry) => entry.id === options.replyTo);
    if (!root) throw new Error("Read GitHub replies: gh: Not Found (HTTP 404)");
    const reply: GitHubComment = {
      ...this.comment(pr, text, "discussion_r"),
      in_reply_to_id: root.id,
      path: root.path,
      line: root.line,
      side: root.side,
      commit_id: root.commit_id,
    };
    pr.published.inline.push(reply);
    return structuredClone(reply);
  }

  /** Add a line comment at the PR's head, which starts a new review thread. */
  async postInlineComment(
    repo: string,
    number: number,
    commitId: string,
    comment: InlinePendingComment,
    submissionId?: string,
  ): Promise<GitHubComment> {
    const pr = this.find(prAlias(repo, number));
    if (pr.activity.head !== commitId)
      throw new Error(
        "The PR has new commits. Refresh and check your comment against the latest changes before submitting.",
      );
    const posted = this.lineComment(pr, comment, markedInlineBody(comment, submissionId), commitId);
    return structuredClone(posted);
  }

  async findPublishedComment(
    repo: string,
    number: number,
    kind: CommentKind,
    submissionId: string,
    expectedBody?: string,
  ): Promise<GitHubComment | undefined> {
    const conversation = this.allComments(this.find(prAlias(repo, number)));
    const comments = kind === "inline" ? conversation.inline : conversation.comments;
    return structuredClone(
      findByMarker(comments, publicationMarker(submissionId, submissionId), expectedBody),
    );
  }

  /** Submit a review and its line comments, which must match the PR's current head and base. */
  async submitReview(
    repo: string,
    number: number,
    submission: ReviewSubmission,
    submissionId?: string,
  ): Promise<GitHubComment> {
    const pr = this.find(prAlias(repo, number));
    if (pr.activity.head !== submission.commitId)
      throw new Error(
        "The PR has new commits. Your comments are still saved in Biff. Refresh to follow unchanged hunks before submitting.",
      );
    if (submission.baseCommitId && pr.base !== submission.baseCommitId)
      throw new Error("The PR base changed. Refresh the comparison before submitting.");
    const id = this.nextId++;
    const review: GitHubComment = {
      id,
      body: withMarker(submission.body, submissionId),
      user: { login: this.login },
      html_url: `${pr.summary.url}#pullrequestreview-${id}`,
      state: reviewStates[submission.event],
      submitted_at: new Date(this.now()).toISOString(),
      commit_id: submission.commitId,
    };
    pr.published.reviews.push(review);
    for (const comment of submission.comments) {
      // With a `submissionId`, each comment's marker holds the comment's own ID, so a retry can match
      // the comments one by one.
      const body = submissionId ? markedInlineBody(comment, comment.id) : comment.body;
      const posted = this.lineComment(pr, comment, body, submission.commitId);
      posted.pull_request_review_id = id;
    }
    return structuredClone(review);
  }

  /** Match GitHub's receipts, including comments sent separately before this review. */
  async findSubmittedReview(
    repo: string,
    number: number,
    submissionId: string,
    submission?: ReviewSubmission,
    beforeWrite = false,
  ): Promise<GitHubComment | undefined> {
    const { reviews, inline } = this.allComments(this.find(prAlias(repo, number)));
    const exact = findByMarker(reviews, publicationMarker(submissionId, submissionId));
    return structuredClone(
      exact ?? (submission && findReviewByComments(reviews, inline, submission, beforeWrite)),
    );
  }

  /**
   * Edit one of the viewer's comments, keeping its receipt marker.
   *
   * Comments that `activity.events` describe are rebuilt on every read, so only published
   * comments and those in `activity.conversation` can change.
   */
  async editOwnComment(
    repo: string,
    number: number,
    id: number,
    kind: CommentKind,
    body: string,
  ): Promise<"edited" | "missing"> {
    const found = this.ownComment(this.find(prAlias(repo, number)), id, kind);
    if (!found) return "missing";
    const comment = found.list[found.index];
    // Preserve the receipt marker, as the real client does.
    comment.body = editedBody(comment.body, body);
    return "edited";
  }

  /** Delete one of the viewer's comments; see `editOwnComment` for which ones can change. */
  async deleteOwnComment(
    repo: string,
    number: number,
    id: number,
    kind: CommentKind,
  ): Promise<"deleted" | "missing"> {
    const found = this.ownComment(this.find(prAlias(repo, number)), id, kind);
    if (!found) return "missing";
    found.list.splice(found.index, 1);
    return "deleted";
  }

  async setThreadResolved(
    repo: string,
    number: number,
    id: string,
    resolved: boolean,
  ): Promise<ThreadResolution> {
    const thread = this.find(prAlias(repo, number)).threads.find((entry) => entry.id === id);
    if (!thread) throw new Error("Thread not found in this PR");
    if (thread.isResolved === resolved) return threadResolution(thread);
    if (!(resolved ? thread.viewerCanResolve : thread.viewerCanUnresolve))
      throw new Error("You cannot change this thread's resolution on GitHub.");
    // A viewer who can change a thread can reopen it once resolved, and resolve it once reopened.
    thread.isResolved = resolved;
    thread.viewerCanResolve = !resolved;
    thread.viewerCanUnresolve = resolved;
    return threadResolution(thread);
  }

  /** Set the viewer's Viewed mark on a file, unless the PR has moved past `head`. */
  async setFileViewed(
    repo: string,
    number: number,
    path: string,
    viewed: boolean,
    head: string,
  ): Promise<void> {
    const pr = this.find(prAlias(repo, number));
    if (pr.activity.head !== head) return;
    pr.viewed[path] = viewed;
  }

  /**
   * Clear the viewer's review request, so Needs Review's discovery no longer finds the PR.
   *
   * Returns the removal time, or undefined when no request was outstanding, as `GhClient` does.
   */
  async removeReviewRequest(repo: string, number: number): Promise<number | undefined> {
    const pr = this.find(prAlias(repo, number));
    if (!pr.activity.reviewRequested) return;
    pr.activity.reviewRequested = false;
    pr.requestedAt = undefined;
    return this.now();
  }

  /**
   * The PR's status, as discovery and tracked lookups report it.
   *
   * A request is dated the first time GitHub reports it, so turning `reviewRequested` back on after
   * it was off is a new request. A test that needs it to be newer than an archive advances `now`.
   */
  private statusOf(pr: FakePullRequest): PullRequestStatus {
    if (!pr.activity.reviewRequested) pr.requestedAt = undefined;
    else pr.requestedAt ??= this.now();
    const activity = structuredClone(pr.activity);
    return {
      head: activity.head,
      state: pr.state,
      reviewDecision: activity.reviewDecision,
      checks: activity.checks,
      reviewRequested: Boolean(activity.reviewRequested),
      ...(pr.requestedAt === undefined ? {} : { reviewRequestedAt: pr.requestedAt }),
    };
  }

  /** What `activity` describes followed by what the fake published, with markers intact. */
  private allComments(pr: FakePullRequest): Conversation {
    const described = pr.activity.conversation ?? this.describedConversation(pr);
    return {
      comments: [...described.comments, ...pr.published.comments],
      inline: [...described.inline, ...pr.published.inline],
      reviews: [...described.reviews, ...pr.published.reviews],
    };
  }

  /** Build the conversation that `activity.events` and `activity.approvers` describe. */
  private describedConversation(pr: FakePullRequest): Conversation {
    const conversation: Conversation = { comments: [], inline: [], reviews: [] };
    for (const event of pr.activity.events) {
      const id = Number(event.key.slice(event.key.indexOf(":") + 1));
      const user = { login: event.actor };
      if (event.kind === "review")
        conversation.reviews.push({
          id,
          user,
          body: event.hasBody === false ? "" : "Review",
          html_url: "",
          state: "COMMENTED",
          submitted_at: event.at,
        });
      else if (event.key.startsWith("general:"))
        conversation.comments.push({ id, user, body: "Reply", html_url: "", created_at: event.at });
      else {
        const root = Number(event.thread?.slice(7) ?? id);
        conversation.inline.push({
          id,
          user,
          body: "Reply",
          html_url: "",
          created_at: event.at,
          ...(root === id ? {} : { in_reply_to_id: root }),
        });
      }
    }
    // Approvals sort before every dated review, so a later decision from the same reviewer wins.
    for (const login of pr.activity.approvers ?? []) {
      const key = login.toLowerCase();
      if (!this.approvals.has(key)) this.approvals.set(key, 900_000 + this.approvals.size);
      conversation.reviews.push({
        id: this.approvals.get(key)!,
        user: { login },
        body: "",
        html_url: "",
        state: "APPROVED",
        submitted_at: "2000-01-01T00:00:00Z",
      });
    }
    return conversation;
  }

  /** A new comment by the viewer, with GitHub's link for its kind. */
  private comment(
    pr: FakePullRequest,
    body: string,
    anchor: "issuecomment" | "discussion_r",
  ): GitHubComment {
    const id = this.nextId++;
    return {
      id,
      body,
      user: { login: this.login },
      html_url: `${pr.summary.url}#${anchor === "issuecomment" ? "issuecomment-" : "discussion_r"}${id}`,
      created_at: new Date(this.now()).toISOString(),
    };
  }

  /** Add a line comment and the review thread it starts. */
  private lineComment(
    pr: FakePullRequest,
    pending: InlinePendingComment,
    body: string,
    commitId: string,
  ): GitHubComment {
    const comment: GitHubComment = {
      ...this.comment(pr, body, "discussion_r"),
      path: pending.path,
      line: pending.line,
      side: pending.side,
      commit_id: commitId,
      ...(pending.start_line
        ? { start_line: pending.start_line, start_side: pending.start_side }
        : {}),
    };
    pr.published.inline.push(comment);
    pr.threads.push({
      id: `PRRT_${comment.id}`,
      isResolved: false,
      viewerCanResolve: true,
      viewerCanUnresolve: true,
      comments: { nodes: [{ databaseId: comment.id }] },
    });
    return comment;
  }

  /**
   * Find a comment the viewer may change, in the list that holds it.
   *
   * GitHub may let a repository admin change anyone's comment; Biff restricts edits to the author.
   */
  private ownComment(
    pr: FakePullRequest,
    id: number,
    kind: CommentKind,
  ): { list: GitHubComment[]; index: number } | undefined {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid comment ID");
    const lists =
      kind === "inline"
        ? [pr.published.inline, pr.activity.conversation?.inline ?? []]
        : [pr.published.comments, pr.activity.conversation?.comments ?? []];
    for (const list of lists) {
      const index = list.findIndex((comment) => comment.id === id);
      if (index < 0) continue;
      if (list[index].user.login.toLowerCase() !== this.login.toLowerCase())
        throw new Error("You can only change your own comments.");
      return { list, index };
    }
    return undefined;
  }

  /**
   * Route calls to `fault.method` through its faults first.
   *
   * The method is wrapped on this instance the first time a fault names it. Each call waits for
   * every matching fault in turn, so a failure throws before the real answer, and a hold delays it.
   */
  private addFault(fault: Fault): void {
    this.faults.add(fault);
    if (this.intercepted.has(fault.method)) return;
    this.intercepted.add(fault.method);
    const methods = this as unknown as Record<
      GitHubMethod,
      (...args: unknown[]) => Promise<unknown>
    >;
    const original = methods[fault.method].bind(this);
    methods[fault.method] = async (...args) => {
      for (const entry of this.faults)
        if (
          entry.method === fault.method &&
          (entry.argument === undefined || args.includes(entry.argument))
        )
          await entry.before();
      return original(...args);
    };
  }

  /** The PR an alias names, such as `example/repo/1`. */
  private find(alias: string, missing = `Not Found (HTTP 404): ${alias}`): FakePullRequest {
    const pr = this.pullRequests.find(
      (entry) => prAlias(entry.summary.repository.nameWithOwner, entry.summary.number) === alias,
    );
    if (!pr) throw new Error(missing);
    return pr;
  }

  /** The PR in `repo` whose commits include `sha`, which holds that commit's files. */
  private pullRequestWithCommit(repo: string, sha: string): FakePullRequest | undefined {
    return this.pullRequests.find(
      (entry) =>
        entry.summary.repository.nameWithOwner.toLowerCase() === repo.toLowerCase() &&
        entry.commits.some((commit) => commit.sha === sha),
    );
  }
}

/** Tests can hold or fail a request. For `overviewAndStatus`, target `pullRequest` or `status` individually. */
export type GitHubMethod = Exclude<keyof GitHubClient, "overviewAndStatus">;

/** A hold or failure on calls to `method`. With `argument` set, it applies only to calls that pass it. */
interface Fault {
  method: GitHubMethod;
  argument?: string | number;
  before(): Promise<void>;
}

/** The review state GitHub gives each submitted event. */
const reviewStates: Record<ReviewSubmission["event"], string> = {
  APPROVE: "APPROVED",
  REQUEST_CHANGES: "CHANGES_REQUESTED",
  COMMENT: "COMMENTED",
};

/** The PR's diff from its base to its head: the matching comparison, or else `patch`. */
function currentDiff(pr: FakePullRequest): string {
  return pr.comparisons[`${pr.base}...${pr.activity.head}`] ?? pr.patch;
}

/** The PR's REST metadata, as `GhClient.pullRequest` returns it. */
function metadata(pr: FakePullRequest): PullRequest {
  return {
    number: pr.summary.number,
    title: pr.summary.title,
    body: pr.body,
    html_url: pr.summary.url,
    state: pr.state === "OPEN" ? "open" : "closed",
    draft: pr.summary.isDraft,
    user: structuredClone(pr.summary.author),
    updated_at: pr.summary.updatedAt,
    created_at: pr.summary.createdAt,
    head: { sha: pr.activity.head, ref: pr.headRef },
    base: { sha: pr.base, ref: pr.baseRef },
    ...(pr.changedFiles === undefined ? {} : { changed_files: pr.changedFiles }),
  };
}

/** A commit with only a SHA that matters, for PRs whose tests don't describe their commits. */
export function commitAt(sha: string): Commit {
  return { sha, commit: { message: "Commit", author: { name: "Author", date: "2000-01-01" } } };
}

/** A thread's resolution and what the viewer may change. */
function threadResolution(thread: GitHubThread): ThreadResolution {
  return {
    id: thread.id,
    resolved: thread.isResolved,
    canResolve: thread.viewerCanResolve,
    canReopen: thread.viewerCanUnresolve,
  };
}

/** `body` with the hidden marker for `submissionId` appended, or `body` alone without one. */
function withMarker(body: string, submissionId: string | undefined): string {
  return submissionId === undefined
    ? body
    : `${body}\n\n${publicationMarker(submissionId, submissionId)}`;
}
