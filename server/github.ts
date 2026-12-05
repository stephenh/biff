import { findReview, findOrCreateReview } from "./reviewStore";
import type {
  Commit,
  Conversation,
  DiscussionComment,
  DraftComment,
  FailedCheck,
  GitHubReview,
  MentionUser,
  PullRequest,
  PullRequestStatus,
  PullRequestSummary,
  ReviewSubmission,
} from "../shared/types";
import type { RunCommand } from "./commands";
import { hideWhitespace } from "../shared/hideWhitespace";
import { stackPosition, type StackPullRequest } from "./prStack";
import { RepositoryUsers } from "./repositoryUsers";
import type { PullTimeline, TrackedPullRequest } from "../shared/inbox";
import type { Storage } from "./storage";
import { PrActivity, type ActivitySnapshot } from "./prActivity";
import { parsePatchFiles } from "@pierre/diffs";
import { conversationActivity } from "../shared/commentActivity";
import { ThreadSync } from "./threadSync";
import { viewerReviewStatus } from "../shared/pullRequestStatus";
import { prHunkProgress } from "./logicalHunks";
import { reviewChangesStatus } from "./reviewChanges";
import { invalidateSinceReview } from "./sinceReview";
import { prAlias } from "../shared/reviewAlias";
import { notifyDiscussion } from "./discussionThreads";

interface StatusPR {
  reviewDecision: string;
  createdAt?: string;
  reviewRequests?: { nodes: { requestedReviewer: { login?: string } | null }[] };
  /** Present only where the query asks for `requestTimelineFields`. */
  timelineItems?: RequestTimeline;
  latestOpinionatedReviews: { nodes: { author: { login: string } | null; state: string }[] };
  commits: {
    nodes: {
      commit: {
        author: { user: { login: string } | null };
        statusCheckRollup: { state: string } | null;
      };
    }[];
  };
}
interface DashboardPR extends PullRequestSummary, StatusPR {
  headRefOid: string;
  baseRefOid?: string;
  body?: string;
  state?: string;
  headRefName?: string;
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

const statusFields = `reviewDecision
  reviewRequests(first: 100) { nodes { requestedReviewer { ... on User { login } } } }
  latestOpinionatedReviews(first: 100) { nodes { author { login } state } }
  commits(last: 1) { nodes { commit { author { user { login } } statusCheckRollup { state } } } }`;
/**
 * GitHub's latest review requests on a PR, which date the viewer's outstanding request.
 *
 * Fifty events cover any PR whose reviewers aren't re-requested dozens of times.
 */
const requestTimelineFields = `timelineItems(last: 50, itemTypes: [REVIEW_REQUESTED_EVENT]) {
  nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { login } } } }
}`;
const dashboardFields = `number title url repository { nameWithOwner } author { login } isDraft updatedAt createdAt
  headRefOid baseRefOid body state headRefName baseRefName changedFiles ${statusFields}`;

/** GitHub operations use gh's existing credentials, never browser tokens. */
export class GitHub {
  private viewer?: Promise<string>;
  private commentWrites = new Map<string, Promise<DiscussionComment>>();
  private reviewWrites = new Map<string, Promise<DiscussionComment>>();
  readonly threadSync: ThreadSync;
  private dashboardMetadata = new Map<string, Omit<PullTimeline, "events">>();
  private dashboardComparisons = new Map<string, { head: string; base: string }>();
  private users: RepositoryUsers;
  private sources = new Map<string, ReturnType<GitHub["loadContents"]>>();
  constructor(
    private run: RunCommand,
    private storage: Storage,
  ) {
    this.users = new RepositoryUsers(run, storage);
    this.threadSync = new ThreadSync(storage, this);
  }

  /**
   * Discover authored PRs or all review requests, ordered by most recently updated.
   *
   * Fetch head and check status in the same query so large queues do not need one metadata request per PR.
   */
  async dashboard(view: string): Promise<PullRequestSummary[]> {
    const viewer = await this.viewerLogin();
    // Old queue links still discover review requests; author filtering belongs to the UI.
    const filter =
      view === "requested" || view === "dependabot"
        ? `review-requested:${viewer}`
        : `author:${viewer}`;
    // One 100-result query with nested review/check connections can approach GitHub's
    // ten-second query timeout. Keep the same bounded discovery window in smaller pages.
    const query = `query($search: String!, $cursor: String) {
      search(query: $search, type: ISSUE, first: 25, after: $cursor) {
        nodes { ... on PullRequest { ${dashboardFields} } }
        pageInfo { hasNextPage endCursor }
      }
    }`;
    const found = new Map<string, DashboardPR>();
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const result = JSON.parse(
        await this.read(
          [
            "gh",
            "api",
            "graphql",
            "-f",
            `query=${query}`,
            "-f",
            `search=is:pr is:open ${filter} sort:updated-desc`,
            ...(cursor ? ["-f", `cursor=${cursor}`] : []),
          ],
          `Discover ${view} PRs (page ${page + 1})`,
        ),
      ) as GraphqlResult<{
        search: {
          nodes: DashboardPR[];
          pageInfo?: { hasNextPage: boolean; endCursor: string | null };
        };
      }>;
      const data = graphqlData(result)!;
      for (const pr of data.search.nodes.filter((pr) => Boolean(pr?.url)))
        found.set(prAlias(pr.repository.nameWithOwner, pr.number), pr);
      const next = data.search.pageInfo;
      if (!next?.hasNextPage) break;
      if (!next.endCursor || next.endCursor === cursor)
        throw new Error(`Could not advance ${view} PR discovery`);
      cursor = next.endCursor;
    }
    const requestedAt = await this.reviewRequestTimes([...found.values()], viewer);
    return [...found.values()].map((pr) => this.rememberDashboardPR(pr, viewer, requestedAt));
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
      const result = JSON.parse(
        await this.read(
          ["gh", "api", "graphql", "-f", `query=query { ${fields.join("\n")} }`],
          `Read review requests ${start + 1}–${start + batch.length}`,
        ),
      ) as GraphqlResult<
        Record<string, { pullRequest: { timelineItems: RequestTimeline } | null } | null>
      >;
      const data = graphqlData(result);
      for (const [index, pr] of batch.entries())
        times.set(
          prAlias(pr.repository.nameWithOwner, pr.number),
          requestTime(data?.[`p${index}`]?.pullRequest?.timelineItems, pr.createdAt, viewer),
        );
    }
    return times;
  }

  /**
   * Clear only the authenticated user's outstanding request, leaving teams and past reviews intact.
   *
   * Returns GitHub's time for the removal, in epoch ms, or undefined when no request was outstanding.
   * The inbox dates an archive with it, so a later request compares against GitHub's own clock.
   */
  async removeReviewRequest(repo: string, number: string): Promise<number | undefined> {
    const endpoint = pullEndpoint(repo, number);
    const viewer = await this.viewerLogin();
    const pr = await this.get<{ state: string; requested_reviewers: { login: string }[] }>(
      endpoint,
    );
    if (
      pr.state !== "open" ||
      !pr.requested_reviewers.some(
        (reviewer) => reviewer.login.toLowerCase() === viewer.toLowerCase(),
      )
    )
      return;

    const removed = JSON.parse(
      await this.run(
        ["gh", "api", `${endpoint}/requested_reviewers`, "--method", "DELETE", "--input", "-"],
        { input: JSON.stringify({ reviewers: [viewer] }) },
      ),
    ) as { updated_at?: string };
    // GitHub answers with the updated PR. Without its time, Biff's clock is the best guess.
    const at = Date.parse(removed.updated_at ?? "");
    return Number.isFinite(at) ? at : Date.now();
  }

  /**
   * Refresh only known PRs, in bounded batches, without searching review history.
   *
   * Missing or inaccessible results are failures, not evidence that a PR closed.
   * I.e. p0 and p1 address two stored repository/number pairs in one GraphQL call.
   */
  async trackedPullRequests(ids: string[]): Promise<TrackedPullRequest[]> {
    const viewer = await this.viewerLogin();
    const results: TrackedPullRequest[] = [];
    for (let start = 0; start < ids.length; start += 25) {
      const batch = ids.slice(start, start + 25);
      const fields = batch.map((id, index) => {
        const [owner, repo, number] = id.split("/");
        pullEndpoint(`${owner}/${repo}`, number);
        if (id.split("/").length !== 3) throw new Error("Invalid PR");
        return `p${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { pullRequest(number: ${Number(number)}) { state closedAt mergedAt ${dashboardFields} } }`;
      });
      const result = JSON.parse(
        await this.read(
          ["gh", "api", "graphql", "-f", `query=query { ${fields.join("\n")} }`],
          `Refresh tracked PRs ${start + 1}–${start + batch.length}`,
        ),
      ) as GraphqlResult<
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
      >;
      const data = graphqlData(result);
      const prs = batch.map((id, index) => {
        const pr = data?.[`p${index}`]?.pullRequest;
        if (!pr || !["OPEN", "CLOSED", "MERGED"].includes(pr.state))
          throw new Error(`Could not refresh tracked PR ${id}`);
        return pr;
      });
      const requestedAt = await this.reviewRequestTimes(prs, viewer);
      for (const pr of prs) {
        results.push({
          pr: this.rememberDashboardPR(pr, viewer, requestedAt),
          state: pr.state,
          closedAt: pr.mergedAt ?? pr.closedAt,
          tab: pr.author?.login === viewer ? "authored" : "requested",
        });
      }
    }
    return results;
  }

  /**
   * Combine the queue's batched status with its paginated discussion.
   *
   * Unchanged PRs reuse saved events; status still comes from the current queue refresh.
   */
  async dashboardActivity(
    repo: string,
    number: string,
    previous?: PullTimeline,
  ): Promise<ActivitySnapshot> {
    const alias = prAlias(repo, number);
    const activities = new PrActivity(this.storage.db);
    const discussionVersion = activities.version(alias);
    const startedAt = Date.now();
    const metadata = this.dashboardMetadata.get(prAlias(repo, number));
    if (!metadata) throw new Error("Load the PR queue before its activity");
    let events = previous?.events;
    let conversation: Conversation | undefined;
    // Older saved snapshots lack thread membership; reload them without resetting read markers.
    if (
      events?.some(
        (event) =>
          (event.kind === "reply" && !event.thread) ||
          (event.kind === "review" && event.hasBody === undefined),
      )
    )
      events = undefined;
    if (!events) {
      const endpoint = pullEndpoint(repo, number);
      const [comments, inline, reviews] = await Promise.all([
        this.pages<DiscussionComment>(`${repoEndpoint(repo)}/issues/${number}/comments`),
        this.pages<DiscussionComment>(`${endpoint}/comments`),
        this.pages<DiscussionComment>(`${endpoint}/reviews`),
      ]);
      conversation = { comments, inline, reviews };
      events = conversationActivity(conversation);
    }
    await this.threadSync.refresh(
      repo,
      number,
      undefined,
      this.dashboardComparisons.get(prAlias(repo, number)),
    );
    return {
      ...metadata,
      events,
      ...(conversation ? { conversation } : { reuseDiscussion: true }),
      ...(discussionVersion === undefined ? {} : { discussionVersion }),
      startedAt,
    };
  }

  /** The PR's diff at `head`, verified complete and still current before follow-up reconciliation clears flags. */
  async verifiedPrDiff(
    repo: string,
    number: string,
    head: string,
  ): Promise<{ patch: string; commits: string[] }> {
    const pr = await this.pullRequest(repo, number);
    if (pr.head.sha !== head)
      throw new Error("PR changed while refreshing follow-ups; retrying on the next refresh");
    const raw = await this.read([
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
    const commits = await this.pages<Commit>(`${pullEndpoint(repo, number)}/commits`);
    if ((await this.pullRequest(repo, number)).head.sha !== head)
      throw new Error("PR changed while refreshing follow-ups; retrying on the next refresh");
    return { patch: hideWhitespace(raw), commits: commits.map((commit) => commit.sha) };
  }

  /** Prefer the PR author within GitHub's repository-specific mention suggestions. */
  async mentionUsers(repo: string, number: string, search: string): Promise<MentionUser[]> {
    if (search.length > 100) throw new Error("Mention search is too long");
    // Open reviews already have this metadata; typing must not fetch the PR on every keystroke.
    const saved = this.storage.db
      .query<{ author: string }, [string]>("SELECT author FROM prs WHERE id=?")
      .get(prAlias(repo, number));
    const author = saved?.author ?? (await this.pullRequest(repo, number)).user.login;
    return this.users.search(repo, search, author);
  }

  /**
   * Change GitHub's personal Viewed mark rather than publishing a review.
   *
   * `head` is the commit the reader reviewed. After a newer push, GitHub's marks describe a diff the
   * reader hasn't seen, so this changes nothing; the next save on the new head sets the mark.
   */
  async setFileViewed(
    repo: string,
    number: string,
    path: string,
    viewed: boolean,
    head: string,
  ): Promise<void> {
    const pr = await this.get<{ node_id: string; head: { sha: string } }>(
      pullEndpoint(repo, number),
    );
    if (pr.head.sha !== head) return;
    const action = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
    const query = `mutation($pullRequestId: ID!, $path: String!) {
      ${action}(input: { pullRequestId: $pullRequestId, path: $path }) { clientMutationId }
    }`;
    await this.run([
      "gh",
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `pullRequestId=${pr.node_id}`,
      "-f",
      `path=${path}`,
    ]);
  }

  /** Read inline comments to recover publication receipts after an interrupted local save. */
  async inlineComments(repo: string, number: string): Promise<DiscussionComment[]> {
    return this.pages<DiscussionComment>(`${pullEndpoint(repo, number)}/comments`);
  }

  /** Read PR lifecycle state without downloading its diff. */
  async pullRequest(repo: string, number: string): Promise<PullRequest> {
    return this.get<PullRequest>(pullEndpoint(repo, number));
  }

  /** Pin diffs to SHAs so a concurrent push cannot mismatch line-comment coordinates. */
  async review(repo: string, number: string, commit: string): Promise<GitHubReview> {
    const endpoint = pullEndpoint(repo, number);
    const [pr, commits] = await Promise.all([
      this.get<PullRequest>(endpoint),
      this.pages<Commit>(`${endpoint}/commits`),
    ]);
    if (commit !== "all" && !commits.some((entry) => entry.sha === commit))
      throw new Error("That commit is not in this PR. Refresh the commit list.");
    const diffEndpoint =
      commit === "all"
        ? `${repoEndpoint(repo)}/compare/${pr.base.sha}...${pr.head.sha}`
        : `${repoEndpoint(repo)}/commits/${commit}`;
    const patch = await this.read([
      "gh",
      "api",
      diffEndpoint,
      "-H",
      "Accept: application/vnd.github.diff",
    ]);
    return { pr, commits, patch: hideWhitespace(patch), commit };
  }

  /** Fetch immutable full-PR comparisons for hunk anchors without re-reading mutable metadata. */
  async patch(repo: string, base: string, head: string): Promise<string> {
    if (!/^[a-f0-9]{40}$/.test(base) || !/^[a-f0-9]{40}$/.test(head))
      throw new Error("Invalid comparison");
    return hideWhitespace(
      await this.read([
        "gh",
        "api",
        `${repoEndpoint(repo)}/compare/${base}...${head}`,
        "-H",
        "Accept: application/vnd.github.diff",
      ]),
    );
  }

  /** Load stack metadata separately so repository-wide lookup cannot delay the diff. */
  async stack(repo: string, number: string) {
    const pulls = await this.pages<StackPullRequest>(`${repoEndpoint(repo)}/pulls?state=open`);
    const stack = stackPosition(pulls, Number(number));
    if (!stack) return stack;

    // The list already includes both SHAs. Never download a diff just to fill a stack badge.
    for (const pr of stack.pulls) {
      const source = pulls.find((entry) => entry.number === pr.number)!;
      if (!source.head.sha || !source.base.sha) continue;
      // A stacked PR nobody has opened in Biff has no review, and so no progress.
      const review = findReview(this.storage.db, prAlias(repo, pr.number));
      const progress =
        review && prHunkProgress(this.storage.db, review.id, source.head.sha, source.base.sha);
      if (progress) pr.progress = progress;
    }
    return stack;
  }

  /** Load live review and CI status independently so status failures cannot block the diff. */
  async status(repo: string, number: string): Promise<PullRequestStatus> {
    const [owner, name] = repo.split("/");
    const query = `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) { pullRequest(number: $number) {
        ${statusFields} createdAt ${requestTimelineFields}
      } }
    }`;
    const [viewer, raw] = await Promise.all([
      this.viewerLogin(),
      this.read([
        "gh",
        "api",
        "graphql",
        "-f",
        `query=${query}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-F",
        `number=${number}`,
      ]),
    ]);
    const result = JSON.parse(raw) as GraphqlResult<{
      repository: { pullRequest: StatusPR | null } | null;
    }>;
    const pr = graphqlData(result)?.repository?.pullRequest;
    if (!pr) throw new Error("Could not load PR status");
    const status = {
      ...reviewStatus(pr, viewer),
      ...(requestsViewer(pr, viewer)
        ? { reviewRequestedAt: requestTime(pr.timelineItems, pr.createdAt, viewer) }
        : {}),
    };
    return {
      ...status,
      ...viewerReviewStatus(status, viewer),
      ...reviewChangesStatus(this.storage.db, prAlias(repo, number), viewer),
    };
  }

  /**
   * Resolve failed head checks to their provider's job/build links only when requested.
   *
   * Paginate both GitHub check runs and legacy commit statuses without adding one
   * CI-detail query per PR to every queue refresh.
   */
  async failedChecks(repo: string, number: string): Promise<FailedCheck[]> {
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
    if (!/^[a-f0-9]{40}$/.test(head) || !/^[a-f0-9]{40}$/.test(base))
      throw new Error("Invalid commit");
    return (
      await this.get<{ merge_base_commit: { sha: string } }>(
        `${repoEndpoint(repo)}/compare/${base}...${head}`,
      )
    ).merge_base_commit.sha;
  }

  /** Load the exact old/new files behind an immutable PR or single-commit diff. */
  async contents(
    repo: string,
    head: string,
    base: string,
    path: string,
    oldPath: string,
    single: boolean,
  ) {
    if (!/^[a-f0-9]{40}$/.test(head) || !/^[a-f0-9]{40}$/.test(base))
      throw new Error("Invalid commit");
    // Reconciliation and the browser request the same immutable source. Share both
    // in-flight requests and results, with a bounded cache for long-running daemons.
    const key = JSON.stringify([repo.toLowerCase(), head, base, path, oldPath, single]);
    let source = this.sources.get(key);
    if (!source) {
      source = this.loadContents(repo, head, base, path, oldPath, single);
      this.sources.set(key, source);
      if (this.sources.size > 128) this.sources.delete(this.sources.keys().next().value!);
      void source.catch(() => {
        if (this.sources.get(key) === source) this.sources.delete(key);
      });
    }
    return source;
  }

  /** Resolve the old side against the same immutable comparison used by the diff. */
  private async loadContents(
    repo: string,
    head: string,
    base: string,
    path: string,
    oldPath: string,
    single: boolean,
  ) {
    const before = single
      ? (await this.get<{ parents: { sha: string }[] }>(`${repoEndpoint(repo)}/commits/${head}`))
          .parents[0]?.sha
      : (
          await this.get<{ merge_base_commit: { sha: string } }>(
            `${repoEndpoint(repo)}/compare/${base}...${head}`,
          )
        ).merge_base_commit.sha;
    if (!before) throw new Error("No parent for this commit");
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
      return await this.read([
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

  /** Include pagination for long-running PR discussions and review threads. */
  async conversation(repo: string, number: string): Promise<Conversation> {
    const alias = prAlias(repo, number);
    const activities = new PrActivity(this.storage.db);
    // A comment, edit or resolution Biff saves during the fetch is newer than what GitHub sends.
    const startedAt = Date.now();
    const conversation = await this.fetchConversation(repo, number);
    const { comments, inline, reviews, viewer } = conversation;
    if (!this.storage.db.query("SELECT id FROM prs WHERE id=?").get(alias)) {
      const [tracked] = await this.trackedPullRequests([alias]);
      activities.summary(tracked.pr);
    }
    const review = await findOrCreateReview(this.storage, alias);
    this.storage.db.transaction(() => {
      // A partial import leaves the inbox's copy stale, so its next refresh reads every page.
      if (!activities.conversation(alias, { comments, inline, reviews }, startedAt))
        this.storage.db.query("UPDATE prs SET activity_updated=NULL WHERE id=?").run(alias);
      this.storage.db.query("UPDATE prs SET conversation_viewer=? WHERE id=?").run(viewer!, alias);
      invalidateSinceReview(this.storage.db, review.id, viewer!);
    })();
    if (inline.length) {
      // The import may have published local messages and added GitHub threads that need attachments.
      notifyDiscussion(this.storage);
      await this.threadSync.refresh(repo, number);
    }
    const attached = await this.threadSync.attach(repo, number, inline.map(stripPublicationMarker));
    return { ...conversation, inline: attached };
  }

  /**
   * Fetch a complete remote discussion without committing it ahead of newer local acknowledgements.
   *
   * Inline comments keep their hidden publication markers, so the import can match them to the
   * local messages they were published from. `PrActivity` strips the markers when it saves them.
   */
  async fetchConversation(repo: string, number: string): Promise<Conversation> {
    const endpoint = pullEndpoint(repo, number);
    const [comments, inline, reviews, threads, viewer] = await Promise.all([
      this.pages<DiscussionComment>(`${repoEndpoint(repo)}/issues/${number}/comments`),
      this.pages<DiscussionComment>(`${endpoint}/comments`),
      this.pages<DiscussionComment>(`${endpoint}/reviews`),
      this.reviewThreads(repo, number),
      this.viewerLogin(),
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
  async reviewThreads(repo: string, number: string): Promise<GitHubThread[]> {
    const query = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          reviewThreads(first: 100, after: $endCursor) {
            nodes { id isResolved viewerCanResolve viewerCanUnresolve comments(first: 1) { nodes { databaseId } } }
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

  /** Resolve/reopen only a thread verified to belong to this PR. */
  async resolveThread(
    repo: string,
    number: string,
    id: string,
    resolved: boolean,
  ): Promise<NonNullable<DiscussionComment["reviewThread"]>> {
    const thread = (await this.reviewThreads(repo, number)).find((entry) => entry.id === id);
    if (!thread) throw new Error("Thread not found in this PR");
    if (thread.isResolved === resolved) {
      const resolution = threadResolution(thread);
      new PrActivity(this.storage.db).resolution(prAlias(repo, number), resolution);
      return resolution;
    }
    if (!(resolved ? thread.viewerCanResolve : thread.viewerCanUnresolve))
      throw new Error("You cannot change this thread's resolution on GitHub.");
    const action = resolved ? "resolveReviewThread" : "unresolveReviewThread";
    const query = `mutation($threadId: ID!) { ${action}(input: { threadId: $threadId }) { thread { id isResolved viewerCanResolve viewerCanUnresolve } } }`;
    const result = JSON.parse(
      await this.run(["gh", "api", "graphql", "-f", `query=${query}`, "-f", `threadId=${id}`]),
    ) as GraphqlResult<Record<string, { thread: GitHubThread }>>;
    const updated = graphqlData(result)?.[action]?.thread;
    if (!updated)
      throw new Error("GitHub did not return the updated thread. Retry to confirm its state.");
    const resolution = threadResolution(updated);
    new PrActivity(this.storage.db).resolution(prAlias(repo, number), resolution);
    return resolution;
  }

  /** Submit a review against the exact head the person reviewed. */
  async submitReview(
    repo: string,
    number: string,
    submission: ReviewSubmission,
    requestId?: string,
  ): Promise<DiscussionComment> {
    if (requestId !== undefined) {
      const key = `${prAlias(repo, number)}:${requestId}`;
      const existing = this.reviewWrites.get(key);
      if (existing) return existing;
      const task = this.publishReview(repo, number, submission, requestId);
      this.reviewWrites.set(key, task);
      void task.catch(() => this.reviewWrites.delete(key));
      return task;
    }
    return this.writeReview(repo, number, submission);
  }

  /** Resolve a retry before validating anchors: an already-published hunk may have changed since success. */
  async submittedReview(
    repo: string,
    number: string,
    requestId: string,
    submission?: ReviewSubmission,
  ): Promise<DiscussionComment | undefined> {
    const pending = this.reviewWrites.get(`${prAlias(repo, number)}:${requestId}`);
    if (pending) return pending;
    return this.reviewReceipt(repo, number, requestId, submission);
  }

  /** Recover an interrupted write by its receipt, never by blindly sending the review again. */
  private async publishReview(
    repo: string,
    number: string,
    submission: ReviewSubmission,
    requestId: string,
  ): Promise<DiscussionComment> {
    try {
      const receipt = await this.reviewReceipt(repo, number, requestId, submission);
      if (receipt) return receipt;
      const marker = publicationMarker(requestId, requestId);
      return await this.writeReview(
        repo,
        number,
        { ...submission, body: `${submission.body}\n\n${marker}` },
        true,
      );
    } catch (cause) {
      if (!isConnectionError(cause)) throw cause;
      try {
        const receipt = await this.reviewReceipt(repo, number, requestId, submission);
        if (receipt) return receipt;
      } catch {
        /* No receipt means unconfirmed, not rejected or safe to resend automatically. */
      }
      throw new Error(
        "GitHub connection was interrupted. Your review is saved in Biff, but publication is unconfirmed. Retry will check GitHub before resubmitting.",
      );
    }
  }

  /**
   * Find the exact receipt, or a later acknowledged review that fulfilled the same message intent.
   *
   * Adding a summary after a failed attempt must not leave the older attempt able to repost its identical comments.
   */
  private async reviewReceipt(
    repo: string,
    number: string,
    requestId: string,
    submission?: ReviewSubmission,
  ): Promise<DiscussionComment | undefined> {
    const reviews = await this.pages<DiscussionComment>(`${pullEndpoint(repo, number)}/reviews`);
    const exact = findByMarker(reviews, publicationMarker(requestId, requestId));
    if (exact || !submission?.comments.length || submission.comments.some((comment) => !comment.id))
      return exact;
    const comments = await this.pages<DiscussionComment>(`${pullEndpoint(repo, number)}/comments`);
    const roots = submission.comments.map((comment) =>
      comments.find(
        (entry) =>
          !entry.in_reply_to_id &&
          hasMarker(entry, publicationMarker(comment.id!, comment.id!)) &&
          stripPublicationMarker(entry).body === comment.body,
      ),
    );
    const reviewId = roots[0]?.pull_request_review_id;
    if (!reviewId || roots.some((root) => root?.pull_request_review_id !== reviewId)) return;
    const receipt = reviews.find((review) => review.id === reviewId);
    if (!receipt || receipt.state === "PENDING") return;
    if (
      (submission.event === "APPROVE" && receipt.state !== "APPROVED") ||
      (submission.event === "REQUEST_CHANGES" && receipt.state !== "CHANGES_REQUESTED")
    )
      return;
    return !submission.body.trim() || stripPublicationMarker(receipt).body === submission.body
      ? receipt
      : undefined;
  }

  /** GitHub sees only its coordinate contract; Biff identities stay in hidden retry receipts. */
  private async writeReview(
    repo: string,
    number: string,
    submission: ReviewSubmission,
    marked = false,
  ): Promise<DiscussionComment> {
    const endpoint = pullEndpoint(repo, number);
    const pr = await this.get<PullRequest>(endpoint);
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
      body:
        marked && comment.id
          ? `${comment.body}\n\n${publicationMarker(comment.id, comment.id)}`
          : comment.body,
    }));
    return this.write(`${endpoint}/reviews`, {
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

  /** Post a general PR comment, or reply to an existing inline thread. */
  async comment(repo: string, number: string, body: string, replyTo?: number, requestId?: string) {
    const endpoint = pullEndpoint(repo, number);
    const comment = await this.publishComment(
      repo,
      number,
      replyTo === undefined ? "general" : "inline",
      body,
      requestId,
      (text) =>
        replyTo !== undefined
          ? this.write(`${endpoint}/comments/${replyTo}/replies`, { body: text })
          : this.write(`${repoEndpoint(repo)}/issues/${number}/comments`, { body: text }),
    );
    // Inline receipts are attached to their existing local message by ThreadSync/the publisher.
    // Allocating a second message here would race that acknowledgement's GitHub-ID constraint.
    if (replyTo === undefined) {
      await findOrCreateReview(this.storage, prAlias(repo, number));
      this.storage.db.transaction(() =>
        new PrActivity(this.storage.db).comment(prAlias(repo, number), comment, "issue_comment"),
      )();
    } else new PrActivity(this.storage.db).markDiscussionChanged(prAlias(repo, number));
    return comment;
  }

  /** Publish one line comment against the exact head shown in the diff. */
  async inlineComment(
    repo: string,
    number: string,
    commitId: string,
    comment: DraftComment & { start_line?: number; start_side?: "LEFT" | "RIGHT" },
    requestId?: string,
  ) {
    const endpoint = pullEndpoint(repo, number);
    const published = await this.publishComment(
      repo,
      number,
      "inline",
      comment.body,
      requestId,
      async (body) => {
        const pr = await this.get<PullRequest>(endpoint);
        if (pr.head.sha !== commitId)
          throw new Error(
            "The PR has new commits. Refresh and check your comment against the latest changes before submitting.",
          );
        return this.write(`${endpoint}/comments`, {
          commit_id: commitId,
          path: comment.path,
          side: comment.side,
          line: comment.line,
          ...(comment.start_line
            ? { start_line: comment.start_line, start_side: comment.start_side }
            : {}),
          body,
        });
      },
    );
    new PrActivity(this.storage.db).markDiscussionChanged(prAlias(repo, number));
    return published;
  }

  /** Recover a published inline comment before requiring its old hunk to still exist. */
  async submittedComment(
    repo: string,
    number: string,
    requestId: string,
  ): Promise<DiscussionComment | undefined> {
    const pending = this.commentWrites.get(`${prAlias(repo, number)}:${requestId}`);
    if (pending) return pending;
    return findByMarker(
      await this.pages<DiscussionComment>(`${pullEndpoint(repo, number)}/comments`),
      publicationMarker(requestId, requestId),
    );
  }

  /**
   * Recover a published comment before retrying an append that may already have reached GitHub.
   *
   * Reuse the existing hidden publication marker format so edits preserve the receipt and Biff
   * hides it from the discussion. Looking up the marker also recovers across server restarts.
   */
  private publishComment(
    repo: string,
    number: string,
    kind: "inline" | "general",
    body: string,
    requestId: string | undefined,
    write: (body: string) => Promise<DiscussionComment>,
  ): Promise<DiscussionComment> {
    if (requestId === undefined) return write(body);
    const key = `${prAlias(repo, number)}:${requestId}`;
    const pending = this.commentWrites.get(key);
    if (pending) return pending;

    const marker = publicationMarker(requestId, requestId);
    const endpoint =
      kind === "inline"
        ? `${pullEndpoint(repo, number)}/comments`
        : `${repoEndpoint(repo)}/issues/${number}/comments`;
    const task = this.pages<DiscussionComment>(endpoint).then(
      (comments) => findByMarker(comments, marker) ?? write(`${body}\n\n${marker}`),
    );
    this.commentWrites.set(key, task);
    void task.catch(() => this.commentWrites.delete(key));
    return task;
  }

  /** Restrict edits to the author even when GitHub grants broader repository permissions. */
  async editOrDeleteComment(
    repo: string,
    number: string,
    id: number,
    kind: "inline" | "general",
    body?: string,
  ): Promise<void> {
    const pull = pullEndpoint(repo, number);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid comment ID");
    const comments = await this.pages<DiscussionComment>(
      kind === "inline" ? `${pull}/comments` : `${repoEndpoint(repo)}/issues/${number}/comments`,
    );
    const comment = comments.find((entry) => entry.id === id);
    if (!comment) {
      // A retry after GitHub accepted a deletion should still remove the saved local copy.
      if (body === undefined) {
        new PrActivity(this.storage.db).editOrDeleteComment(prAlias(repo, number), id, kind);
        return;
      }
      throw new Error("Comment not found in this PR");
    }
    if (comment.user.login.toLowerCase() !== (await this.viewerLogin()).toLowerCase())
      throw new Error("You can only change your own comments.");
    const endpoint = `${repoEndpoint(repo)}/${kind === "inline" ? "pulls" : "issues"}/comments/${id}`;
    if (body === undefined) await this.run(["gh", "api", endpoint, "--method", "DELETE"]);
    else {
      // Preserve the receipt marker so interrupted publication can still recover this message.
      const marker = comment.body.match(publicationMarkerSuffix)?.[0] ?? "";
      await this.run(["gh", "api", endpoint, "--method", "PATCH", "--input", "-"], {
        input: JSON.stringify({ body: body + marker }),
      });
    }
    new PrActivity(this.storage.db).editOrDeleteComment(prAlias(repo, number), id, kind, body);
  }

  /** Share head, checks, and current approvals between discovered requests and retained reviews. */
  private rememberDashboardPR(
    pr: DashboardPR,
    viewer: string,
    requestedAt: Map<string, number>,
  ): PullRequestSummary {
    const head = pr.commits.nodes.at(-1)?.commit;
    if (pr.baseRefOid)
      this.dashboardComparisons.set(prAlias(pr.repository.nameWithOwner, pr.number), {
        head: pr.headRefOid,
        base: pr.baseRefOid,
      });
    this.dashboardMetadata.set(prAlias(pr.repository.nameWithOwner, pr.number), {
      head: pr.headRefOid,
      headAuthor: head?.author.user?.login || "",
      ...reviewStatus(pr, viewer),
      reviewRequestedAt: requestedAt.get(prAlias(pr.repository.nameWithOwner, pr.number)),
    });
    if (
      pr.body !== undefined &&
      pr.headRefName !== undefined &&
      pr.baseRefName !== undefined &&
      pr.baseRefOid &&
      pr.state
    ) {
      new PrActivity(this.storage.db).metadata(pr.repository.nameWithOwner, {
        number: pr.number,
        title: pr.title,
        body: pr.body,
        html_url: pr.url,
        state: pr.state === "OPEN" ? "open" : "closed",
        draft: pr.isDraft,
        user: pr.author ?? { login: "ghost" },
        updated_at: pr.updatedAt,
        created_at: pr.createdAt,
        head: { sha: pr.headRefOid, ref: pr.headRefName },
        base: { sha: pr.baseRefOid, ref: pr.baseRefName },
        changed_files: pr.changedFiles,
      });
    }
    return {
      number: pr.number,
      title: pr.title,
      url: pr.url,
      repository: pr.repository,
      author: pr.author ?? { login: "ghost" },
      isDraft: pr.isDraft,
      updatedAt: pr.updatedAt,
      createdAt: pr.createdAt,
    };
  }

  /** Share the authenticated identity until the server restarts, retrying failed lookups. */
  viewerLogin(): Promise<string> {
    this.viewer ??= this.get<{ login: string }>("user")
      .then((user) => user.login)
      .catch((error) => {
        this.viewer = undefined;
        throw error;
      });
    return this.viewer;
  }

  /**
   * Run a query scoped to one PR, with every page that gh follows through `$endCursor`.
   *
   * Every page is checked for GraphQL errors, which GitHub reports with HTTP 200.
   */
  private async prGraphqlPages<T>(repo: string, number: string, query: string): Promise<T[]> {
    const [owner, name] = repo.split("/");
    const pages: GraphqlResult<T>[] = JSON.parse(
      await this.read([
        "gh",
        "api",
        "graphql",
        "--paginate",
        "--slurp",
        "-f",
        `query=${query}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-F",
        `number=${number}`,
      ]),
    );
    return pages.map((page) => graphqlData(page)!);
  }

  /**
   * Retry safe reads, not publication, with a small delay for transient gateway/server failures.
   *
   * Bound the entire request to three attempts. Rate limits and permission errors are not
   * transient server failures; leave them to the caller's cooldown rather than hammering GitHub.
   */
  private async read(args: string[], operation = `Read GitHub ${args[2]}`): Promise<string> {
    // Attempts are numbered 0, 1 and 2; `attempt < 2` below means "a retry is left".
    // Whether to force HTTP/1.1 after a dropped connection. It is set at most once.
    let http1 = false;
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      try {
        // `gh` is a Go program; GODEBUG=http2client=0 turns off its HTTP/2 client,
        // keeping any GODEBUG settings already in the environment.
        return await this.run(
          args,
          http1
            ? { env: { GODEBUG: [process.env.GODEBUG, "http2client=0"].filter(Boolean).join(",") } }
            : undefined,
        );
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        const serverFailure = /\bHTTP (500|502|503|504)\b/.test(message);
        // The first dropped connection retries at once over HTTP/1.1. That retry
        // uses up one of the three attempts. A second dropped connection fails.
        if (attempt < 2 && isConnectionError(cause) && !http1) {
          http1 = true;
          continue;
        }
        // A 5xx retries after 1000 * 2^attempt ms plus 0–249 ms of jitter: about
        // 1s after attempt 0 and 2s after attempt 1. Attempt 2 does not retry.
        if (attempt < 2 && serverFailure) {
          const delay = 1000 * 2 ** attempt + Math.floor(Math.random() * 250);
          console.warn("Retrying GitHub read", {
            operation,
            attempt: attempt + 1,
            elapsedMs: Date.now() - started,
            delayMs: delay,
            error: message,
          });
          // Pace read retries without holding a database transaction or a shared review lock.
          await Bun.sleep(delay);
          continue;
        }
        // Out of retries, or not a retryable failure (rate limits, permissions, 404s).
        // `elapsedMs` here and above times only the last attempt.
        if (serverFailure)
          console.warn("GitHub read failed", {
            operation,
            attempts: attempt + 1,
            elapsedMs: Date.now() - started,
            error: message,
          });
        if (isConnectionError(cause))
          throw new Error(
            "GitHub connection was interrupted. Your saved notes are safe; retry to check GitHub.",
          );
        throw new Error(`${operation}: ${message}`);
      }
    }
  }

  private async get<T>(endpoint: string): Promise<T> {
    return JSON.parse(await this.read(["gh", "api", endpoint]));
  }
  private async pages<T>(endpoint: string): Promise<T[]> {
    const pages: T[][] = JSON.parse(
      await this.read([
        "gh",
        "api",
        `${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=100`,
        "--paginate",
        "--slurp",
      ]),
    );
    return pages.flat();
  }

  /** JSON stdin preserves markdown, Unicode, newlines, and numeric line coordinates. */
  private async write(endpoint: string, body: unknown) {
    return JSON.parse(
      await this.run(["gh", "api", endpoint, "--method", "POST", "--input", "-"], {
        input: JSON.stringify(body),
      }),
    );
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

/** The review-request events `requestTimelineFields` reads; other event types come back as empty objects. */
interface RequestTimeline {
  nodes: ({ createdAt: string; requestedReviewer?: { login?: string } | null } | null)[];
}

interface GitHubThread {
  id: string;
  isResolved: boolean;
  viewerCanResolve: boolean;
  viewerCanUnresolve: boolean;
  comments: { nodes: { databaseId: number }[] };
}

/** A GraphQL response. GitHub reports query errors here with HTTP 200, not as a failed request. */
interface GraphqlResult<T> {
  data?: T;
  errors?: { message: string }[];
}

/**
 * The hidden marker ending a published comment's body, which a retry finds to recover a lost receipt.
 *
 * The groups hold the marker's thread ID and message ID.
 */
const publicationMarkerSuffix = /\n\n<!-- biff:([a-f0-9-]+):([a-f0-9-]+) -->\s*$/;

/**
 * The hidden receipt Biff appends to a published body, so a retry can find what GitHub already accepted.
 *
 * I.e. a local thread's reply is `<!-- biff:<thread ID>:<message ID> -->`; a review or immediate comment repeats its submission ID.
 */
export function publicationMarker(threadId: string, messageId: string): string {
  return `<!-- biff:${threadId}:${messageId} -->`;
}

/** The local thread and message named by a published body's marker, if it has one. */
export function publicationMarkerIds(
  body: string,
): { threadId: string; messageId: string } | undefined {
  const match = body.match(publicationMarkerSuffix);
  return match ? { threadId: match[1], messageId: match[2] } : undefined;
}

/** The comment or review whose body ends with `marker`, if GitHub already accepted it. */
export function findByMarker(
  comments: DiscussionComment[],
  marker: string,
): DiscussionComment | undefined {
  return comments.find((comment) => hasMarker(comment, marker));
}

/** Whether a published body ends with `marker`; GitHub may add trailing whitespace. */
function hasMarker(comment: DiscussionComment, marker: string): boolean {
  return Boolean(comment.body?.trimEnd().endsWith(marker));
}

/** Hide publication receipts from discussion text while leaving GitHub's stored body intact for recovery. */
function stripPublicationMarker(comment: DiscussionComment): DiscussionComment {
  return { ...comment, body: withoutPublicationMarker(comment.body ?? "") };
}

/** A published body without its hidden receipt marker, as the reader wrote it. */
export function withoutPublicationMarker(body: string): string {
  return body.replace(publicationMarkerSuffix, "");
}

/** Return a GraphQL response's data, or throw the errors GitHub reported instead. */
function graphqlData<T>(result: GraphqlResult<T>): T | undefined {
  if (result.errors?.length)
    throw new Error(result.errors.map((error) => error.message).join("; "));
  return result.data;
}

/** A GitHub thread's resolution and what the viewer may change, as Biff stores it. */
function threadResolution(thread: GitHubThread): NonNullable<DiscussionComment["reviewThread"]> {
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
function pullEndpoint(repo: string, number: string): string {
  if (!/^[1-9]\d*$/.test(number)) throw new Error("Invalid GitHub repository or PR number.");
  return `${repoEndpoint(repo)}/pulls/${number}`;
}

/** Transport failures do not say whether a write reached GitHub; HTTP validation errors are different. */
function isConnectionError(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return /GitHub connection was interrupted|stream error:.*(?:CANCEL|INTERNAL_ERROR|REFUSED_STREAM)|HTTP\/2|connection reset|unexpected EOF|TLS handshake timeout|i\/o timeout|timeout awaiting response headers/i.test(
    message,
  );
}

/** Normalize the same GitHub status fields for both the queue and an independently opened PR. */
function reviewStatus(pr: StatusPR, viewer: string) {
  const check = pr.commits.nodes.at(-1)?.commit.statusCheckRollup?.state;
  // GitHub keeps each reviewer's current decision here, so a later
  // comment-only review does not hide an existing approval.
  const approvers = pr.latestOpinionatedReviews.nodes
    .flatMap((review) =>
      review.state === "APPROVED" && review.author ? [review.author.login] : [],
    )
    .sort((a, b) => a.localeCompare(b));
  const changeRequesters = pr.latestOpinionatedReviews.nodes
    .flatMap((review) =>
      review.state === "CHANGES_REQUESTED" && review.author ? [review.author.login] : [],
    )
    .sort((a, b) => a.localeCompare(b));
  return {
    reviewDecision: pr.reviewDecision || "REVIEW_REQUIRED",
    approvers,
    changeRequesters,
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

/** Keep failed jobs and statuses; missing or unsafe provider URLs fall back to GitHub checks. */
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
