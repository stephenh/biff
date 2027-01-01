import { createHash } from "node:crypto";
import type {
  Commit,
  FailedCheck,
  PullRequestDiff,
  MentionUser,
  PullRequest,
  PullRequestStatus,
  PullRequestSummary,
} from "../../shared/pullRequests/pullRequests";
import type { Conversation, GitHubComment } from "../../shared/discussions/githubComments";
import type { PendingComment, ReviewSubmission } from "../../shared/discussions/pendingReview";
import type { RunCommand } from "../daemon/commands";
import { hideWhitespace } from "../../shared/diffs/hideWhitespace";
import type { InboxTab, PullRequestRead, TrackedPullRequest } from "../../shared/inbox/inbox";
import { parsePatchFiles } from "@pierre/diffs";
import { prAlias } from "../../shared/reviews/reviewAliases";
import { GhCommand } from "./ghCommand";

/** GitHub includes these fields on the PR itself. Only the client needs them for writes. */
interface RestPullRequest extends PullRequest {
  node_id: string;
  requested_reviewers: { login: string }[];
}

interface StatusPR {
  headRefOid: string;
  reviewDecision: string;
  state?: TrackedPullRequest["state"];
  createdAt?: string;
  reviewRequests?: { nodes: { requestedReviewer: { login?: string } | null }[] };
  /** Present only where the query asks for `requestTimelineFields`. */
  timelineItems?: RequestTimeline;
  commits: {
    nodes: {
      commit: { statusCheckRollup: { state: string } | null };
    }[];
  };
}
interface DashboardPR extends PullRequestSummary, StatusPR {
  baseRefOid?: string;
  body?: string;
  headRefName?: string;
  headRepository?: { nameWithOwner: string } | null;
  baseRefName?: string;
  changedFiles?: number;
}
type CheckContext =
  | {
      __typename: "CheckRun";
      name: string;
      conclusion: string | null;
      detailsUrl: string | null;
      url: string;
    }
  | { __typename: "StatusContext"; context: string; state: string; targetUrl: string | null };
interface CheckPage {
  repository: {
    pullRequest: {
      commits: {
        nodes: {
          commit: { statusCheckRollup: { contexts: { nodes: (CheckContext | null)[] } } | null };
        }[];
      };
    } | null;
  } | null;
}

const statusFields = `headRefOid reviewDecision state
  reviewRequests(first: 100) { nodes { requestedReviewer { ... on User { login } } } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;
/**
 * GitHub's latest review requests on a PR, which date the viewer's outstanding request.
 *
 * Fifty events cover any PR whose reviewers aren't re-requested dozens of times.
 */
const requestTimelineFields = `timelineItems(last: 50, itemTypes: [REVIEW_REQUESTED_EVENT]) {
  nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { login } } } }
}`;
const pullRequestFields = `number title url repository { nameWithOwner } author { login } isDraft updatedAt createdAt
  baseRefOid body headRefName headRepository { nameWithOwner } baseRefName changedFiles ${statusFields}`;

/**
 * Everything Biff reads from and writes to GitHub. It returns what GitHub said; callers save it.
 *
 * `GhClient` implements it with the `gh` command; tests use the stateful `FakeGitHub`. Writes
 * never retry. A `submissionId` adds a hidden marker so a retry finds what GitHub already accepted.
 */
export interface GitHubClient {
  // Identity and lookups
  viewer(): Promise<string>;
  mentionableUsers(repo: string): Promise<MentionUser[]>;
  attachment(id: string): Promise<Response>;
  // PR discovery and status
  searchPullRequests(tab: InboxTab): Promise<PullRequestRead[]>;
  trackedPullRequests(aliases: string[]): Promise<TrackedPullRequest[]>;
  pullRequest(repo: string, number: number): Promise<PullRequest>;
  status(repo: string, number: number): Promise<PullRequestStatus>;
  /** Start both requests together. Separate promises let callers use either result if the other fails. */
  overviewAndStatus(repo: string, number: number): OverviewAndStatus;
  failedChecks(repo: string, number: number): Promise<FailedCheck[]>;
  openPullRequests(repo: string): Promise<PullRequest[]>;
  // Conversation
  conversation(repo: string, number: number): Promise<Conversation>;
  inlineComments(repo: string, number: number): Promise<GitHubComment[]>;
  reviewThreads(repo: string, number: number): Promise<GitHubThread[]>;
  // Diffs and commits
  pullRequestDiff(repo: string, number: number, commit: string): Promise<PullRequestDiff>;
  patch(repo: string, base: string, head: string): Promise<string>;
  commits(repo: string, number: number): Promise<Commit[]>;
  verifiedPrDiff(
    repo: string,
    number: number,
    head: string,
  ): Promise<{ patch: string; commits: string[] }>;
  mergeBase(repo: string, base: string, head: string): Promise<string>;
  comparison(repo: string, head: string, base: string, single: boolean): Promise<Comparison>;
  contents(
    repo: string,
    head: string,
    base: string,
    path: string,
    oldPath: string,
    single: boolean,
  ): Promise<DiffContents>;
  // Writes
  postComment(
    repo: string,
    number: number,
    body: string,
    options?: { replyTo?: number; submissionId?: string },
  ): Promise<GitHubComment>;
  postInlineComment(
    repo: string,
    number: number,
    commitId: string,
    comment: InlinePendingComment,
    submissionId?: string,
  ): Promise<GitHubComment>;
  findPublishedComment(
    repo: string,
    number: number,
    kind: CommentKind,
    submissionId: string,
    expectedBody?: string,
  ): Promise<GitHubComment | undefined>;
  submitReview(
    repo: string,
    number: number,
    submission: ReviewSubmission,
    submissionId?: string,
  ): Promise<GitHubComment>;
  findSubmittedReview(
    repo: string,
    number: number,
    submissionId: string,
    submission?: ReviewSubmission,
    beforeWrite?: boolean,
  ): Promise<GitHubComment | undefined>;
  editOwnComment(
    repo: string,
    number: number,
    id: number,
    kind: CommentKind,
    body: string,
  ): Promise<"edited" | "missing">;
  deleteOwnComment(
    repo: string,
    number: number,
    id: number,
    kind: CommentKind,
  ): Promise<"deleted" | "missing">;
  setThreadResolved(
    repo: string,
    number: number,
    id: string,
    resolved: boolean,
  ): Promise<ThreadResolution>;
  setFileViewed(
    repo: string,
    number: number,
    path: string,
    viewed: boolean,
    head: string,
  ): Promise<void>;
  removeReviewRequest(repo: string, number: number): Promise<number | undefined>;
}

interface OverviewAndStatus {
  overview: Promise<PullRequest>;
  status: Promise<PullRequestStatus>;
}

/** Share the parallel reads between the real client and the fake, including any holds or failures. */
export function overviewAndStatus(
  this: Pick<GitHubClient, "pullRequest" | "status">,
  repo: string,
  number: number,
): OverviewAndStatus {
  return { overview: this.pullRequest(repo, number), status: this.status(repo, number) };
}

/** The GitHub client over `gh`, which uses gh's existing credentials, never browser tokens. */
export class GhClient implements GitHubClient {
  private login?: Promise<string>;
  /** Answers from `comparison`, by repository, head and base. */
  private comparisons = new Map<string, Promise<Comparison>>();
  private gh: GhCommand;
  constructor(private run: RunCommand) {
    this.gh = new GhCommand(run);
  }

  /**
   * Discover the viewer's authored PRs or review requests, ordered by most recently updated.
   *
   * Fetch head and check status in the same query so large queues do not need one metadata request per PR.
   */
  async searchPullRequests(tab: InboxTab): Promise<PullRequestRead[]> {
    const viewer = await this.viewer();
    // Author filtering within review requests belongs to the UI.
    const filter = tab === "requested" ? `review-requested:${viewer}` : `author:${viewer}`;
    // One 100-result query with nested review/check connections can approach GitHub's
    // ten-second query timeout. Keep the same bounded discovery window in smaller pages.
    const query = `query($search: String!, $cursor: String) {
      search(query: $search, type: ISSUE, first: 25, after: $cursor) {
        nodes { ... on PullRequest { ${pullRequestFields} } }
        pageInfo { hasNextPage endCursor }
      }
    }`;
    const found = new Map<string, DashboardPR>();
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const data = (await this.gh.graphql<{
        search: {
          nodes: DashboardPR[];
          pageInfo?: { hasNextPage: boolean; endCursor: string | null };
        };
      }>(
        query,
        {
          fields: {
            search: `is:pr is:open ${filter} sort:updated-desc`,
            // The first page has no cursor.
            ...(cursor ? { cursor } : {}),
          },
        },
        `Discover ${tab} PRs (page ${page + 1})`,
      ))!;
      for (const pr of data.search.nodes.filter((pr) => Boolean(pr?.url)))
        found.set(prAlias(pr.repository.nameWithOwner, pr.number), pr);
      const next = data.search.pageInfo;
      if (!next?.hasNextPage) break;
      if (!next.endCursor || next.endCursor === cursor)
        throw new Error(`Could not advance ${tab} PR discovery`);
      cursor = next.endCursor;
    }
    const requestedAt = await this.reviewRequestTimes([...found.values()], viewer);
    return [...found.values()].map((pr) => pullRequestRead(pr, viewer, requestedAt));
  }

  /**
   * When GitHub last requested the viewer's review on each PR that still requests it, by alias.
   *
   * Discovery's query already nears GitHub's ten-second timeout, so the request timelines are a
   * second query, batched like `trackedPullRequests`, and only for PRs whose requests name the viewer.
   */
  private async reviewRequestTimes(
    prs: DashboardPR[],
    viewer: string,
  ): Promise<Map<string, number>> {
    const requested = prs.filter((pr) => requestsViewer(pr, viewer));
    const times = new Map<string, number>();
    for (let start = 0; start < requested.length; start += 25) {
      const batch = requested.slice(start, start + 25);
      const fields = batch.map((pr, index) => {
        const [owner, name] = pr.repository.nameWithOwner.split("/");
        return `p${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${Number(pr.number)}) { ${requestTimelineFields} } }`;
      });
      const data = await this.gh.graphql<
        Record<string, { pullRequest: { timelineItems: RequestTimeline } | null } | null>
      >(
        `query { ${fields.join("\n")} }`,
        {},
        `Read review requests ${start + 1}–${start + batch.length}`,
      );
      for (const [index, pr] of batch.entries())
        times.set(
          prAlias(pr.repository.nameWithOwner, pr.number),
          requestTime(data?.[`p${index}`]?.pullRequest?.timelineItems, pr.createdAt, viewer),
        );
    }
    return times;
  }

  /**
   * Clear only the reader's outstanding request, leaving teams and past reviews intact.
   *
   * Returns GitHub's time for the removal, in epoch ms, or undefined when no request was outstanding.
   * The inbox dates an archive with it, so a later request compares against GitHub's own clock.
   */
  async removeReviewRequest(repo: string, number: number): Promise<number | undefined> {
    const endpoint = pullEndpoint(repo, number);
    const viewer = await this.viewer();
    const pr = await this.pullRequest(repo, number);
    if (
      pr.state !== "open" ||
      !pr.requested_reviewers.some(
        (reviewer) => reviewer.login.toLowerCase() === viewer.toLowerCase(),
      )
    )
      return;

    const removed = await this.gh.write<{ updated_at?: string }>(
      `${endpoint}/requested_reviewers`,
      { reviewers: [viewer] },
      "DELETE",
    );
    // GitHub answers with the updated PR. Without its time, Biff's clock is the best guess.
    const at = Date.parse(removed.updated_at ?? "");
    return Number.isFinite(at) ? at : Date.now();
  }

  /**
   * Refresh only known PRs, in bounded batches, without searching review history.
   *
   * A PR GitHub doesn't return, or can't show, fails the read; it doesn't mean the PR closed.
   * I.e. p0 and p1 address two stored repository/number pairs in one GraphQL call.
   */
  async trackedPullRequests(ids: string[]): Promise<TrackedPullRequest[]> {
    const viewer = await this.viewer();
    const results: TrackedPullRequest[] = [];
    for (let start = 0; start < ids.length; start += 25) {
      const batch = ids.slice(start, start + 25);
      const fields = batch.map((id, index) => {
        const [owner, repo, number] = id.split("/");
        pullEndpoint(`${owner}/${repo}`, Number(number));
        if (id.split("/").length !== 3) throw new Error("Invalid PR");
        return `p${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { pullRequest(number: ${number}) { closedAt mergedAt ${pullRequestFields} } }`;
      });
      const data = await this.gh.graphql<
        Record<
          string,
          {
            pullRequest: DashboardPR & {
              state: TrackedPullRequest["state"];
              closedAt: string | null;
              mergedAt: string | null;
            };
          } | null
        >
      >(
        `query { ${fields.join("\n")} }`,
        {},
        `Refresh tracked PRs ${start + 1}–${start + batch.length}`,
      );
      const prs = batch.map((id, index) => {
        const pr = data?.[`p${index}`]?.pullRequest;
        if (!pr || !["OPEN", "CLOSED", "MERGED"].includes(pr.state))
          throw new Error(`Could not refresh tracked PR ${id}`);
        return pr;
      });
      const requestedAt = await this.reviewRequestTimes(prs, viewer);
      for (const pr of prs) {
        results.push({
          ...pullRequestRead(pr, viewer, requestedAt),
          state: pr.state,
          closedAt: pr.closedAt,
          mergedAt: pr.mergedAt,
          tab: pr.author?.login === viewer ? "authored" : "requested",
        });
      }
    }
    return results;
  }

  /** The PR's diff at `head`, verified complete and still current before follow-up reconciliation clears flags. */
  async verifiedPrDiff(
    repo: string,
    number: number,
    head: string,
  ): Promise<{ patch: string; commits: string[] }> {
    const pr = await this.pullRequest(repo, number);
    if (pr.head.sha !== head)
      throw new Error("PR changed while refreshing follow-ups; retrying on the next refresh");
    const raw = await this.gh.read([
      "gh",
      "api",
      `${repoEndpoint(repo)}/compare/${pr.base.sha}...${head}`,
      "-H",
      "Accept: application/vnd.github.diff",
    ]);
    const files = raw.trim()
      ? parsePatchFiles(raw, undefined, true).flatMap((entry) => entry.files)
      : [];
    if (pr.changed_files === undefined || files.length !== pr.changed_files)
      throw new Error("Incomplete diff; follow-ups were retained");
    const commits = await this.commits(repo, number);
    if ((await this.pullRequest(repo, number)).head.sha !== head)
      throw new Error("PR changed while refreshing follow-ups; retrying on the next refresh");
    return { patch: hideWhitespace(raw), commits: commits.map((commit) => commit.sha) };
  }

  /** Every user GitHub suggests for @-mentions in a repository, across all pages. */
  async mentionableUsers(repo: string): Promise<MentionUser[]> {
    const [owner, name] = repo.split("/");
    const query = `query($owner: String!, $name: String!, $endCursor: String) {
      repository(owner: $owner, name: $name) {
        mentionableUsers(first: 100, after: $endCursor) {
          nodes { login name }
          pageInfo { hasNextPage endCursor }
        }
      }
    }`;
    const pages = await this.gh.graphqlPages<{
      repository: { mentionableUsers: { nodes: MentionUser[] } } | null;
    }>(query, { fields: { owner, name } }, "Read mention suggestions");
    if (!pages.length || pages.some((page) => !page.repository))
      throw new Error("Repository is unavailable");
    return pages.flatMap((page) => page.repository!.mentionableUsers.nodes);
  }

  /**
   * Change the reader's personal Viewed mark on GitHub.
   *
   * The reader reviewed `head`. If the author has pushed since then, the mark would apply
   * to a different diff. Biff skips the write until the reader saves on the new head.
   */
  async setFileViewed(
    repo: string,
    number: number,
    path: string,
    viewed: boolean,
    head: string,
  ): Promise<void> {
    const pr = await this.pullRequest(repo, number);
    if (pr.head.sha !== head) return;
    const action = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
    const query = `mutation($pullRequestId: ID!, $path: String!) {
      ${action}(input: { pullRequestId: $pullRequestId, path: $path }) { clientMutationId }
    }`;
    await this.gh.mutate(query, { fields: { pullRequestId: pr.node_id, path } });
  }

  /** Read inline comments to recover publication receipts after an interrupted local save. */
  async inlineComments(repo: string, number: number): Promise<GitHubComment[]> {
    return this.gh.pages<GitHubComment>(`${pullEndpoint(repo, number)}/comments`);
  }

  /** Read the PR overview, including its current head, without downloading the diff. */
  async pullRequest(repo: string, number: number): Promise<RestPullRequest> {
    return this.gh.get<RestPullRequest>(pullEndpoint(repo, number));
  }

  overviewAndStatus = overviewAndStatus;

  /**
   * The PR's diff, for every change (`"all"`) or one of its commits, with the PR and its commits.
   *
   * The full diff compares the exact base and head SHAs from the PR read. So a push meanwhile can't
   * give line comments the coordinates of a different diff.
   */
  async pullRequestDiff(repo: string, number: number, commit: string): Promise<PullRequestDiff> {
    const [pr, commits] = await Promise.all([
      this.pullRequest(repo, number),
      this.commits(repo, number),
    ]);
    if (commit !== "all" && !commits.some((entry) => entry.sha === commit))
      throw new Error("That commit is not in this PR. Refresh the commit list.");
    const diffEndpoint =
      commit === "all"
        ? `${repoEndpoint(repo)}/compare/${pr.base.sha}...${pr.head.sha}`
        : `${repoEndpoint(repo)}/commits/${commit}`;
    const patch = await this.gh.read([
      "gh",
      "api",
      diffEndpoint,
      "-H",
      "Accept: application/vnd.github.diff",
    ]);
    return { pr, commits, patch: hideWhitespace(patch), commit };
  }

  /** The PR's commits, oldest first. */
  async commits(repo: string, number: number): Promise<Commit[]> {
    return this.gh.pages<Commit>(`${pullEndpoint(repo, number)}/commits`);
  }

  /** Fetch immutable full-PR comparisons for hunk anchors without re-reading mutable metadata. */
  async patch(repo: string, base: string, head: string): Promise<string> {
    if (!/^[a-f0-9]{40}$/.test(base) || !/^[a-f0-9]{40}$/.test(head))
      throw new Error("Invalid comparison");
    return hideWhitespace(
      await this.gh.read([
        "gh",
        "api",
        `${repoEndpoint(repo)}/compare/${base}...${head}`,
        "-H",
        "Accept: application/vnd.github.diff",
      ]),
    );
  }

  /** Every open PR in a repository, whether or not it concerns the viewer. */
  async openPullRequests(repo: string): Promise<PullRequest[]> {
    const pulls = await this.gh.pages<PullRequest>(`${repoEndpoint(repo)}/pulls?state=open`);
    // GitHub repeats the full repository in each PR, under `head.repo` and `base.repo`. Biff saves
    // every one of these PRs, so keep only the fields in its overview.
    return pulls.map((pr) => ({
      number: pr.number,
      title: pr.title,
      body: pr.body,
      html_url: pr.html_url,
      state: pr.state,
      draft: pr.draft,
      user: { login: pr.user.login },
      updated_at: pr.updated_at,
      created_at: pr.created_at,
      head: {
        sha: pr.head.sha,
        ref: pr.head.ref,
        repo: pr.head.repo ? { full_name: pr.head.repo.full_name } : null,
      },
      base: { sha: pr.base.sha, ref: pr.base.ref },
    }));
  }

  /**
   * Load live review and CI status independently so status failures cannot block the diff.
   *
   * It has no personal fields; `queryPullRequestStatus` derives them from what Biff saved.
   */
  async status(repo: string, number: number): Promise<PullRequestStatus> {
    const [owner, name] = repo.split("/");
    const query = `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) { pullRequest(number: $number) {
        ${statusFields} createdAt ${requestTimelineFields}
      } }
    }`;
    const [viewer, data] = await Promise.all([
      this.viewer(),
      this.gh.graphql<{ repository: { pullRequest: StatusPR | null } | null }>(query, {
        fields: { owner, name },
        typed: { number },
      }),
    ]);
    const pr = data?.repository?.pullRequest;
    if (!pr) throw new Error("Could not load PR status");
    return {
      ...reviewStatus(pr, viewer),
      ...(requestsViewer(pr, viewer)
        ? { reviewRequestedAt: requestTime(pr.timelineItems, pr.createdAt, viewer) }
        : {}),
    };
  }

  /**
   * Resolve failed head checks to their provider's job/build links only when requested.
   *
   * Paginate both GitHub check runs and legacy commit statuses without adding one
   * CI-detail query per PR to every queue refresh.
   */
  async failedChecks(repo: string, number: number): Promise<FailedCheck[]> {
    const query = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
      repository(owner: $owner, name: $name) { pullRequest(number: $number) {
        commits(last: 1) { nodes { commit { statusCheckRollup {
          contexts(first: 100, after: $endCursor) {
            nodes { __typename
              ... on CheckRun { name conclusion detailsUrl url }
              ... on StatusContext { context state targetUrl }
            }
            pageInfo { hasNextPage endCursor }
          }
        } } } }
      } }
    }`;
    const pages = await this.prGraphqlPages<CheckPage | undefined>(repo, number, query);
    const checks: FailedCheck[] = [];
    for (const page of pages) {
      const pr = page?.repository?.pullRequest;
      if (!pr) throw new Error("Could not load CI checks");
      for (const context of pr.commits.nodes.at(-1)?.commit.statusCheckRollup?.contexts.nodes ??
        []) {
        const check = failedCheck(context, `https://github.com/${repo}/pull/${number}/checks`);
        if (check) checks.push(check);
      }
    }
    return checks;
  }

  /** Resolve the PR fork on GitHub even when the target tip has not been fetched locally. */
  async mergeBase(repo: string, base: string, head: string): Promise<string> {
    return (await this.comparison(repo, head, base, false)).before;
  }

  /**
   * The old side of an immutable PR or single-commit diff, and its changed files' blobs at head.
   *
   * Both SHAs are immutable, so the answer never changes. It's cached because loading a large
   * PR's sources asks once per file, and GitHub's compare answer carries the whole diff: 380 KB
   * and about a second for a 64-file PR. The cache keeps the newest 64 comparisons.
   */
  comparison(repo: string, head: string, base: string, single: boolean): Promise<Comparison> {
    if (!/^[a-f0-9]{40}$/.test(head) || !/^[a-f0-9]{40}$/.test(base))
      return Promise.reject(new Error("Invalid commit"));

    // A single commit's old side is its parent, whatever the PR's base is.
    const key = JSON.stringify([repo.toLowerCase(), head, single ? null : base]);
    let comparison = this.comparisons.get(key);
    if (comparison) return comparison;
    comparison = this.readComparison(repo, head, base, single);
    this.comparisons.set(key, comparison);
    // Past 64 entries, drop the oldest, which is first in the Map's insertion order.
    if (this.comparisons.size > 64) this.comparisons.delete(this.comparisons.keys().next().value!);
    // A failed read leaves the cache, so the next request asks GitHub again.
    void comparison.catch(() => {
      if (this.comparisons.get(key) === comparison) this.comparisons.delete(key);
    });
    return comparison;
  }

  /**
   * Load the exact old/new files behind an immutable PR or single-commit diff.
   *
   * The old side resolves against the same immutable comparison the diff used. `FileSources`
   * caches the answers; call it rather than this.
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
    const [oldContents, newContents] = await Promise.all([
      this.fileContents(repo, before, oldPath),
      this.fileContents(repo, head, path),
    ]);
    // Added/deleted files exist on only one side. Require one successful read so a
    // missing file or repository-wide access failure cannot masquerade as empty source.
    if (oldContents === undefined && newContents === undefined)
      throw new Error("File not found on either side of this diff");
    return {
      oldFile: { name: oldPath, contents: oldContents ?? "" },
      newFile: { name: path, contents: newContents ?? "" },
    };
  }

  /** Fetch raw text at immutable SHAs, preserving renamed paths on each side. */
  private async fileContents(repo: string, sha: string, path: string): Promise<string | undefined> {
    try {
      return await this.gh.read([
        "gh",
        "api",
        `${repoEndpoint(repo)}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`,
        "-H",
        "Accept: application/vnd.github.raw",
      ]);
    } catch (error) {
      // gh reports HTTP failures on stderr; only a missing path is an expected diff side.
      if (error instanceof Error && /\(HTTP 404\)/.test(error.message)) return undefined;
      throw error;
    }
  }

  /**
   * Ask GitHub for a diff's old side and changed files: a commit's parent, or a PR's merge base.
   *
   * GitHub lists at most 300 files in either answer, so a larger diff's other files have no blob.
   */
  private async readComparison(
    repo: string,
    head: string,
    base: string,
    single: boolean,
  ): Promise<Comparison> {
    // A single commit compares against its first parent; a PR compares from where it forked.
    const answer = single
      ? await this.gh.get<{ parents: { sha: string }[]; files?: ComparedFile[] }>(
          `${repoEndpoint(repo)}/commits/${head}`,
        )
      : await this.gh.get<{ merge_base_commit: { sha: string }; files?: ComparedFile[] }>(
          `${repoEndpoint(repo)}/compare/${base}...${head}`,
        );
    const before = "parents" in answer ? answer.parents[0]?.sha : answer.merge_base_commit.sha;
    if (!before) throw new Error("No parent for this commit");

    // Keep only well-formed blob SHAs. Anything else, such as a submodule's empty SHA, gets no
    // blob, and callers fall back to the whole comparison.
    const blobs: Record<string, string> = {};
    for (const file of answer.files ?? [])
      if (/^[a-f0-9]{40}$/.test(file.sha ?? ""))
        blobs[file.filename] = `${file.status}:${file.sha}`;
    return { before, blobs };
  }

  /**
   * Fetch a complete remote discussion without committing it ahead of newer local acknowledgements.
   *
   * Inline comments keep their hidden publication markers, so the import can match them to the
   * local messages they were published from. `conversationImport` strips the markers when it saves them.
   */
  async conversation(repo: string, number: number): Promise<Conversation> {
    const endpoint = pullEndpoint(repo, number);
    const [comments, inline, reviews, threads, viewer] = await Promise.all([
      this.gh.pages<GitHubComment>(`${repoEndpoint(repo)}/issues/${number}/comments`),
      this.gh.pages<GitHubComment>(`${endpoint}/comments`),
      this.gh.pages<GitHubComment>(`${endpoint}/reviews`),
      this.reviewThreads(repo, number),
      this.viewer(),
    ]);
    return {
      comments: comments.map(stripPublicationMarker),
      inline: inline.map((comment) => {
        const thread = threads.find(
          (entry) => entry.comments.nodes[0]?.databaseId === (comment.in_reply_to_id ?? comment.id),
        );
        return {
          ...comment,
          ...(thread ? { reviewThread: threadResolution(thread) } : {}),
        };
      }),
      reviews: reviews.map(stripPublicationMarker),
      viewer,
    };
  }

  /** REST comments have no resolution state; match GraphQL threads by their first comment ID. */
  async reviewThreads(repo: string, number: number): Promise<GitHubThread[]> {
    const query = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          reviewThreads(first: 100, after: $endCursor) {
            nodes { id isResolved viewerCanResolve viewerCanUnresolve comments(first: 100) { nodes { databaseId lastEditedAt } } }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }`;
    const pages = await this.prGraphqlPages<{
      repository: { pullRequest: { reviewThreads: { nodes: GitHubThread[] } } };
    }>(repo, number, query);
    return pages.flatMap((page) => page.repository.pullRequest.reviewThreads.nodes);
  }

  /**
   * Resolve or reopen a thread verified to belong to this PR, and return its resolution.
   *
   * A thread already in the requested state needs no write. The caller saves the result.
   */
  async setThreadResolved(
    repo: string,
    number: number,
    id: string,
    resolved: boolean,
  ): Promise<ThreadResolution> {
    const thread = (await this.reviewThreads(repo, number)).find((entry) => entry.id === id);
    if (!thread) throw new Error("Thread not found in this PR");
    if (thread.isResolved === resolved) return threadResolution(thread);
    if (!(resolved ? thread.viewerCanResolve : thread.viewerCanUnresolve))
      throw new Error("You cannot change this thread's resolution on GitHub.");
    const action = resolved ? "resolveReviewThread" : "unresolveReviewThread";
    const query = `mutation($threadId: ID!) { ${action}(input: { threadId: $threadId }) { thread { id isResolved viewerCanResolve viewerCanUnresolve } } }`;
    const data = await this.gh.mutate<Record<string, { thread: GitHubThread }>>(query, {
      fields: { threadId: id },
    });
    const updated = data?.[action]?.thread;
    if (!updated)
      throw new Error("GitHub did not return the updated thread. Retry to confirm its state.");
    return threadResolution(updated);
  }

  /**
   * Submit a review against the exact head the person reviewed, once and without retries.
   *
   * A `submissionId` adds hidden markers to the review and to each comment with an ID, so
   * `findSubmittedReview` can find them after a lost response.
   */
  async submitReview(
    repo: string,
    number: number,
    submission: ReviewSubmission,
    submissionId?: string,
  ): Promise<GitHubComment> {
    if (submissionId === undefined) return this.writeReview(repo, number, submission);
    const marker = publicationMarker(submissionId, submissionId);
    return this.writeReview(
      repo,
      number,
      { ...submission, body: `${submission.body}\n\n${marker}` },
      true,
    );
  }

  /**
   * The review GitHub accepted for `submissionId`, found by its marker, or undefined.
   *
   * Without that marker, it also accepts a later review whose comments carry the same comment
   * versions and include the requested outcome and summary. I.e. the reader's first attempt failed,
   * and they added a summary and submitted again. Retrying the first attempt then finds the second
   * review, and doesn't post the comments twice.
   */
  async findSubmittedReview(
    repo: string,
    number: number,
    submissionId: string,
    submission?: ReviewSubmission,
    beforeWrite = false,
  ): Promise<GitHubComment | undefined> {
    const reviews = await this.gh.pages<GitHubComment>(`${pullEndpoint(repo, number)}/reviews`);
    const exact = findByMarker(reviews, publicationMarker(submissionId, submissionId));
    if (exact || !submission?.comments.some((comment) => comment.id)) return exact;
    const comments = await this.gh.pages<GitHubComment>(`${pullEndpoint(repo, number)}/comments`);
    return findReviewByComments(reviews, comments, submission, beforeWrite);
  }

  /** GitHub sees only its coordinate contract; Biff identities stay in hidden retry receipts. */
  private async writeReview(
    repo: string,
    number: number,
    submission: ReviewSubmission,
    marked = false,
  ): Promise<GitHubComment> {
    const endpoint = pullEndpoint(repo, number);
    const pr = await this.pullRequest(repo, number);
    if (pr.head.sha !== submission.commitId)
      throw new Error(
        "The PR has new commits. Your comments are still saved in Biff. Refresh to follow unchanged hunks before submitting.",
      );
    if (submission.baseCommitId && pr.base.sha !== submission.baseCommitId)
      throw new Error("The PR base changed. Refresh the comparison before submitting.");
    const comments = submission.comments.map((comment) => ({
      path: comment.path,
      side: comment.side,
      line: comment.line,
      body: marked ? markedInlineBody(comment, comment.id) : comment.body,
    }));
    return this.gh.write(`${endpoint}/reviews`, {
      event: submission.event,
      body: submission.body,
      commit_id: submission.commitId,
      comments,
    });
  }

  /** Load screenshots whose GitHub session cookies cannot accompany cross-site image requests. */
  attachment(id: string): Promise<Response> {
    return githubAttachment(id, this.run);
  }

  /**
   * Post a general PR comment, or reply to an existing inline thread, once and without retries.
   *
   * A `submissionId` adds its hidden marker, so `findPublishedComment` can find it after a lost response.
   */
  async postComment(
    repo: string,
    number: number,
    body: string,
    options: { replyTo?: number; submissionId?: string } = {},
  ): Promise<GitHubComment> {
    const endpoint = pullEndpoint(repo, number);
    const text = withMarker(body, options.submissionId);
    return options.replyTo !== undefined
      ? this.gh.write(`${endpoint}/comments/${options.replyTo}/replies`, { body: text })
      : this.gh.write(`${repoEndpoint(repo)}/issues/${number}/comments`, { body: text });
  }

  /**
   * Publish one line comment against the exact head shown in the diff, once and without retries.
   *
   * A `submissionId` adds its hidden marker, as in `postComment`.
   */
  async postInlineComment(
    repo: string,
    number: number,
    commitId: string,
    comment: InlinePendingComment,
    submissionId?: string,
  ): Promise<GitHubComment> {
    const endpoint = pullEndpoint(repo, number);
    const pr = await this.pullRequest(repo, number);
    if (pr.head.sha !== commitId)
      throw new Error(
        "The PR has new commits. Refresh and check your comment against the latest changes before submitting.",
      );
    return this.gh.write(`${endpoint}/comments`, {
      commit_id: commitId,
      path: comment.path,
      side: comment.side,
      line: comment.line,
      ...(comment.start_line
        ? { start_line: comment.start_line, start_side: comment.start_side }
        : {}),
      body: markedInlineBody(comment, submissionId),
    });
  }

  /**
   * The comment GitHub already accepted for `submissionId`, found by its hidden marker.
   *
   * Looking up the marker recovers a lost response, even across server restarts.
   */
  async findPublishedComment(
    repo: string,
    number: number,
    kind: CommentKind,
    submissionId: string,
    expectedBody?: string,
  ): Promise<GitHubComment | undefined> {
    const endpoint =
      kind === "inline"
        ? `${pullEndpoint(repo, number)}/comments`
        : `${repoEndpoint(repo)}/issues/${number}/comments`;
    return findByMarker(
      await this.gh.pages<GitHubComment>(endpoint),
      publicationMarker(submissionId, submissionId),
      expectedBody,
    );
  }

  /** Edit one of the viewer's comments, or say it's missing from the PR. */
  async editOwnComment(
    repo: string,
    number: number,
    id: number,
    kind: CommentKind,
    body: string,
  ): Promise<"edited" | "missing"> {
    const own = await this.ownComment(repo, number, id, kind);
    if (!own) return "missing";
    // Preserve the receipt marker so interrupted publication can still recover this message.
    await this.gh.write(own.endpoint, { body: editedBody(own.comment.body, body) }, "PATCH");
    return "edited";
  }

  /** Delete one of the viewer's comments, or say it's already missing from the PR. */
  async deleteOwnComment(
    repo: string,
    number: number,
    id: number,
    kind: CommentKind,
  ): Promise<"deleted" | "missing"> {
    const own = await this.ownComment(repo, number, id, kind);
    if (!own) return "missing";
    await this.gh.write(own.endpoint, undefined, "DELETE");
    return "deleted";
  }

  /**
   * The viewer's own comment in this PR, with its endpoint, or undefined when the PR doesn't have
   * it.
   *
   * It throws for another person's comment, even when the viewer's repository role would let
   * GitHub accept the change.
   */
  private async ownComment(
    repo: string,
    number: number,
    id: number,
    kind: CommentKind,
  ): Promise<{ comment: GitHubComment; endpoint: string } | undefined> {
    const pull = pullEndpoint(repo, number);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid comment ID");
    const comments = await this.gh.pages<GitHubComment>(
      kind === "inline" ? `${pull}/comments` : `${repoEndpoint(repo)}/issues/${number}/comments`,
    );
    const comment = comments.find((entry) => entry.id === id);
    if (!comment) return;
    if (comment.user.login.toLowerCase() !== (await this.viewer()).toLowerCase())
      throw new Error("You can only change your own comments.");
    const endpoint = `${repoEndpoint(repo)}/${kind === "inline" ? "pulls" : "issues"}/comments/${id}`;
    return { comment, endpoint };
  }

  /**
   * The authenticated GitHub login, read once and kept until restart.
   *
   * A failed read tries again next time.
   */
  viewer(): Promise<string> {
    this.login ??= this.gh
      .get<{ login: string }>("user")
      .then((user) => user.login)
      .catch((error) => {
        this.login = undefined;
        throw error;
      });
    return this.login;
  }

  /** Run a query scoped to one PR, with every page that gh follows through `$endCursor`. */
  private prGraphqlPages<T>(repo: string, number: number, query: string): Promise<T[]> {
    const [owner, name] = repo.split("/");
    return this.gh.graphqlPages<T>(query, { fields: { owner, name }, typed: { number } });
  }
}

/** Fetch private GitHub screenshots without sending gh credentials to the browser or signed asset host. */
export async function githubAttachment(
  id: string,
  run: RunCommand,
  request: (url: string | URL, options?: RequestInit) => Promise<Response> = fetch,
): Promise<Response> {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id))
    throw new Error("Invalid GitHub attachment");
  const token = (await run(["gh", "auth", "token", "--hostname", "github.com"])).trim();
  let response = await request(`https://github.com/user-attachments/assets/${id}`, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 302) {
    const target = new URL(response.headers.get("location") ?? "");
    if (
      target.protocol !== "https:" ||
      !(
        target.hostname.endsWith(".amazonaws.com") ||
        target.hostname.endsWith(".githubusercontent.com")
      )
    )
      throw new Error("Unexpected GitHub attachment redirect");
    // Signed URLs authorize the asset request themselves; never forward the GitHub token.
    response = await request(target, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  }
  if (!response.ok) throw new Error(`GitHub attachment failed (${response.status})`);
  const type = response.headers.get("content-type")?.split(";")[0].trim() ?? "";
  if (!/^image\/(png|jpeg|gif|webp|avif)$/.test(type))
    throw new Error("Unsupported screenshot format");
  return new Response(response.body, {
    headers: {
      "Content-Type": type,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** The old and new files behind one file of a diff, by name. */
export interface DiffContents {
  oldFile: { name: string; contents: string };
  newFile: { name: string; contents: string };
}

/** The commit a diff compares against, and the identity of each file it changes. */
export interface Comparison {
  /** A PR's merge base, or a single commit's parent. */
  before: string;
  /**
   * Each changed file's status and blob SHA at head, by path, such as `modified:26d497e…`.
   *
   * Two diffs with the same `before` give a path the same old and new text when its entry matches.
   * A file is missing when GitHub left it out of a diff of more than 300 files.
   */
  blobs: Record<string, string>;
}

/** One file of GitHub's compare or commit answer. */
interface ComparedFile {
  filename: string;
  status: string;
  sha?: string | null;
}

/** Whether a comment is a line comment in a review thread or a general PR comment. */
export type CommentKind = "inline" | "general";

/** A line comment to publish, optionally spanning lines from `start_line`. */
export type InlinePendingComment = PendingComment & {
  start_line?: number;
  start_side?: "LEFT" | "RIGHT";
};

/** A GitHub thread's resolution and what the viewer may change, as Biff stores it. */
export type ThreadResolution = NonNullable<GitHubComment["reviewThread"]>;

/** The review-request events `requestTimelineFields` reads; other event types come back as empty objects. */
interface RequestTimeline {
  nodes: ({ createdAt: string; requestedReviewer?: { login?: string } | null } | null)[];
}

/**
 * A GitHub review thread: its node ID, resolution, the viewer's permissions and its first 100 comments.
 *
 * The first comment is the thread's root. `lastEditedAt` is an ISO time, or null for an unedited comment.
 */
export interface GitHubThread {
  id: string;
  isResolved: boolean;
  viewerCanResolve: boolean;
  viewerCanUnresolve: boolean;
  comments: { nodes: { databaseId: number; lastEditedAt?: string | null }[] };
}

/**
 * The hidden marker ending a published comment's body, which a retry finds to recover a lost receipt.
 *
 * The groups hold the thread ID, message ID and optional digest of the original pending text.
 */
const publicationMarkerSuffix =
  /(?:^|\r?\n\r?\n)<!-- biff:([a-f0-9-]+):([a-f0-9-]+)(?::([a-f0-9]{64}))? -->\s*$/;

/** GitHub edits change the visible text but keep the receipt for the original submission. */
export function editedBody(original: string, body: string): string {
  const marker = original.match(publicationMarkerSuffix)?.[0];
  return marker ? `${body}\n\n${marker.trim()}` : body;
}

/**
 * Give the same pending comment version the same receipt in a review and an immediate post.
 *
 * The two IDs still link the post to its Biff message. The digest distinguishes edits to that
 * message even after someone changes the visible text on GitHub.
 */
export function markedInlineBody(
  comment: Pick<PendingComment, "id" | "body">,
  submissionId?: string,
): string {
  if (!comment.id || comment.id !== submissionId) return withMarker(comment.body, submissionId);
  return `${comment.body}\n\n${publicationMarker(comment.id, comment.id, comment.body)}`;
}

/**
 * The hidden receipt Biff appends to a published body, so a retry can find what GitHub already accepted.
 *
 * I.e. a Biff thread's reply is `<!-- biff:<thread ID>:<message ID> -->`; a review or immediate comment repeats its submission ID.
 */
export function publicationMarker(
  threadId: string,
  messageId: string,
  pendingBody?: string,
): string {
  const version = pendingBody === undefined ? "" : `:${bodyDigest(pendingBody)}`;
  return `<!-- biff:${threadId}:${messageId}${version} -->`;
}

/** Match older receipts by visible text because they did not record the submitted version. */
export function matchesSubmittedText(published: string, expected: string): boolean {
  const digest = published.match(publicationMarkerSuffix)?.[3];
  return digest
    ? digest === bodyDigest(expected)
    : withoutPublicationMarker(published) === expected;
}

/** SHA-256 in hex gives the marker a fixed length regardless of the comment size. */
export function bodyDigest(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

/** The Biff thread and message named by a published body's marker, if it has one. */
export function publicationMarkerIds(
  body: string,
): { threadId: string; messageId: string } | undefined {
  const match = body.match(publicationMarkerSuffix);
  return match ? { threadId: match[1], messageId: match[2] } : undefined;
}

/**
 * Recover a later review that already included every comment and the requested summary and outcome.
 *
 * An immediate post can reach GitHub even when its response never reaches Biff. A partial match
 * cannot acknowledge a review, but before a write it must also prevent sending those words twice.
 */
export function findReviewByComments(
  reviews: GitHubComment[],
  comments: GitHubComment[],
  submission: ReviewSubmission,
  beforeWrite: boolean,
): GitHubComment | undefined {
  const roots = comments.filter((entry) => !entry.in_reply_to_id);
  const matches = submission.comments.map((comment) =>
    comment.id
      ? findByMarker(roots, publicationMarker(comment.id, comment.id), comment.body)
      : undefined,
  );
  if (!matches.some(Boolean)) return;

  // GitHub groups a standalone post under an empty COMMENTED review. An explicit Biff review
  // with no visible summary still has a hidden submission marker in its raw body.
  const reviewId = matches[0]?.pull_request_review_id;
  const receipt = reviews.find((review) => review.id === reviewId);
  if (
    receipt &&
    receipt.commit_id === submission.commitId &&
    receipt.state !== "PENDING" &&
    (receipt.state !== "COMMENTED" || receipt.body?.trim()) &&
    matches.every((entry) => entry?.pull_request_review_id === receipt.id) &&
    (submission.event !== "APPROVE" || receipt.state === "APPROVED") &&
    (submission.event !== "REQUEST_CHANGES" || receipt.state === "CHANGES_REQUESTED") &&
    (!submission.body.trim() || stripPublicationMarker(receipt).body === submission.body)
  )
    return receipt;

  if (beforeWrite)
    throw new Error(
      "GitHub already has a comment in this review. Refresh before submitting the remaining review.",
    );
}

/** Prefer the original submission version. Older markers require the visible text to match. */
export function findByMarker(
  comments: GitHubComment[],
  marker: string,
  expectedBody?: string,
): GitHubComment | undefined {
  return comments.find((comment) => {
    const body = comment.body ?? "";
    const ids = publicationMarkerIds(body);
    return (
      ids &&
      publicationMarker(ids.threadId, ids.messageId) === marker &&
      (expectedBody === undefined || matchesSubmittedText(body, expectedBody))
    );
  });
}

/** `body` with the hidden marker for `submissionId` appended, or `body` alone without one. */
function withMarker(body: string, submissionId: string | undefined): string {
  return submissionId === undefined
    ? body
    : `${body}\n\n${publicationMarker(submissionId, submissionId)}`;
}

/** The comment with its hidden publication marker removed, for display. GitHub keeps the marker. */
export function stripPublicationMarker(comment: GitHubComment): GitHubComment {
  return { ...comment, body: withoutPublicationMarker(comment.body ?? "") };
}

/** A published body without its hidden receipt marker, as the reader wrote it. */
export function withoutPublicationMarker(body: string): string {
  return body.replace(publicationMarkerSuffix, "");
}

/** A GitHub thread's resolution and what the viewer may change. */
export function threadResolution(thread: GitHubThread): ThreadResolution {
  return {
    id: thread.id,
    resolved: thread.isResolved,
    canResolve: thread.viewerCanResolve,
    canReopen: thread.viewerCanUnresolve,
  };
}

/** Validate a repository before it becomes part of a gh endpoint path, such as `repos/acme/app`. */
function repoEndpoint(repo: string): string {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("Invalid GitHub repository or PR number.");
  return `repos/${repo}`;
}

/** Validate a PR's repository and number before they become a gh endpoint path. */
function pullEndpoint(repo: string, number: number): string {
  if (!Number.isSafeInteger(number) || number < 1)
    throw new Error("Invalid GitHub repository or PR number.");
  return `${repoEndpoint(repo)}/pulls/${number}`;
}

/**
 * Split one discovered or tracked PR into its summary, status and overview, which the inbox saves.
 *
 * `requestedAt` holds the viewer's request times by alias; see `reviewRequestTimes`.
 */
function pullRequestRead(
  pr: DashboardPR,
  viewer: string,
  requestedAt: Map<string, number>,
): PullRequestRead {
  const alias = prAlias(pr.repository.nameWithOwner, pr.number);
  const author = pr.author ?? { login: "ghost" };
  return {
    pr: {
      number: pr.number,
      title: pr.title,
      url: pr.url,
      repository: pr.repository,
      author,
      isDraft: pr.isDraft,
      updatedAt: pr.updatedAt,
      createdAt: pr.createdAt,
    },
    status: { ...reviewStatus(pr, viewer), reviewRequestedAt: requestedAt.get(alias) },
    // Every query asks for these fields; GitHub omits a deleted base's SHA.
    ...(pr.body !== undefined &&
    pr.headRefName !== undefined &&
    pr.baseRefName !== undefined &&
    pr.baseRefOid &&
    pr.state
      ? {
          overview: {
            number: pr.number,
            title: pr.title,
            body: pr.body,
            html_url: pr.url,
            state: pr.state === "OPEN" ? "open" : "closed",
            draft: pr.isDraft,
            user: author,
            updated_at: pr.updatedAt,
            created_at: pr.createdAt,
            head: {
              sha: pr.headRefOid,
              ref: pr.headRefName,
              repo: pr.headRepository ? { full_name: pr.headRepository.nameWithOwner } : null,
            },
            base: { sha: pr.baseRefOid, ref: pr.baseRefName },
            changed_files: pr.changedFiles,
          },
        }
      : {}),
  };
}

/**
 * Normalize the same GitHub status fields for both the queue and an independently opened PR.
 *
 * Approvers and requested changes come from the saved reviews instead; see `queryPullRequestStatus`.
 */
function reviewStatus(pr: StatusPR, viewer: string): PullRequestStatus {
  const check = pr.commits.nodes.at(-1)?.commit.statusCheckRollup?.state;
  return {
    head: pr.headRefOid,
    ...(pr.state ? { state: pr.state } : {}),
    reviewDecision: pr.reviewDecision || "REVIEW_REQUIRED",
    reviewRequested: requestsViewer(pr, viewer),
    checks:
      check === "SUCCESS"
        ? "Passing"
        : check === "FAILURE" || check === "ERROR"
          ? "Failing"
          : check
            ? "Pending"
            : "No checks",
  };
}

/** Whether GitHub's outstanding requests name the viewer; team requests don't count. */
function requestsViewer(pr: StatusPR, viewer: string): boolean {
  return (
    pr.reviewRequests?.nodes.some(
      (request) => request.requestedReviewer?.login?.toLowerCase() === viewer.toLowerCase(),
    ) ?? false
  );
}

/**
 * When GitHub last requested the viewer's review, in epoch ms, for a PR that requests it now.
 *
 * Without a matching event among the last fifty, the PR's creation time is the earliest the
 * request can be, so it never wakes an archive made after it. I.e. requests at 10:00 and 12:00
 * give 12:00; none give `createdAt`, or 0 without that.
 */
function requestTime(
  timeline: RequestTimeline | undefined,
  createdAt: string | undefined,
  viewer: string,
): number {
  const times = (timeline?.nodes ?? [])
    .flatMap((event) =>
      event?.requestedReviewer?.login?.toLowerCase() === viewer.toLowerCase()
        ? [Date.parse(event.createdAt)]
        : [],
    )
    .filter(Number.isFinite);
  const created = Date.parse(createdAt ?? "");
  return times.length ? Math.max(...times) : Number.isFinite(created) ? created : 0;
}

/**
 * The check's name and link when it failed, or undefined when it passed or is still running.
 *
 * The link is the provider's details page. When the provider gave none, or gave a URL that isn't
 * http or https, it's `fallback`, GitHub's checks page.
 */
function failedCheck(context: CheckContext | null, fallback: string): FailedCheck | undefined {
  if (!context) return;
  const failed =
    context.__typename === "CheckRun"
      ? ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(
          context.conclusion ?? "",
        )
      : ["FAILURE", "ERROR"].includes(context.state);
  if (!failed) return;

  const target =
    context.__typename === "CheckRun" ? context.detailsUrl || context.url : context.targetUrl;
  let url = fallback;
  try {
    const parsed = new URL(target ?? "");
    if (parsed.protocol === "https:" || parsed.protocol === "http:") url = parsed.href;
  } catch {
    /* Some providers omit a details URL; GitHub still has the check's result. */
  }
  return { name: context.__typename === "CheckRun" ? context.name : context.context, url };
}
