import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { GhClient } from "../../../src/server/github/githubClient";
import { withHeadObservations } from "../../../src/server/github/pullRequestHeads";
import type { CommandOptions } from "../../../src/server/daemon/commands";
import { conversationActivity } from "../../../src/shared/discussions/commentActivity";

const head = "a".repeat(40);
const base = "b".repeat(40);
const commit = "c".repeat(40);

describe("githubClient", () => {
  let github: GhClient;
  let written: unknown[];
  let resolved: boolean;
  let retryDelays: number[];
  beforeEach(() => {
    written = [];
    resolved = false;
    github = new GhClient(runFixture);
    // Record read-retry delays instead of waiting seconds for them.
    retryDelays = [];
    spyOn(Bun, "sleep").mockImplementation(async (delay) => {
      retryDelays.push(Number(delay));
    });
  });
  afterEach(() => {
    mock.restore();
  });

  /** Simulate GitHub at the command boundary without making network writes. */
  async function runFixture(args: string[], options?: CommandOptions): Promise<string> {
    const endpoint = args[2];
    if (endpoint === "graphql") {
      const query = args.find((arg) => arg.startsWith("query="))!;
      // Saving a conversation records the PR's summary first.
      if (query.includes("p0: repository")) return trackedFixture(args);
      if (query.includes("reviewThreads(")) {
        if (!args.includes("--paginate") || !args.includes("--slurp"))
          throw new Error("Review threads must include all pages");
        return JSON.stringify(
          [1, 2].map((id) => ({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    nodes: [
                      {
                        id: `THREAD_${id}`,
                        isResolved: resolved,
                        viewerCanResolve: true,
                        viewerCanUnresolve: true,
                        comments: { nodes: [{ databaseId: id }] },
                      },
                    ],
                  },
                },
              },
            },
          })),
        );
      }
      if (query.includes("resolveReviewThread(")) {
        if (!args.includes("threadId=THREAD_2")) throw new Error("Wrong thread ID");
        resolved = !query.includes("unresolveReviewThread(");
        return JSON.stringify({
          data: {
            [resolved ? "resolveReviewThread" : "unresolveReviewThread"]: {
              thread: {
                id: "THREAD_2",
                isResolved: resolved,
                viewerCanResolve: !resolved,
                viewerCanUnresolve: resolved,
              },
            },
          },
        });
      }
      if (query.includes("mentionableUsers")) {
        if (!args.includes("owner=example") || !args.includes("name=project"))
          throw new Error("Unexpected mention repository");
        const users = [{ login: "reviewer-hb", name: "Repository Reviewer" }];
        return JSON.stringify([{ data: { repository: { mentionableUsers: { nodes: users } } } }]);
      }
      if (query.includes("mutation")) {
        written.push({
          viewed: query.includes("markFileAsViewed(") && !query.includes("unmarkFileAsViewed("),
          path: args.find((arg) => arg.startsWith("path="))?.slice(5),
          pullRequestId: args.find((arg) => arg.startsWith("pullRequestId="))?.slice(14),
        });
        return JSON.stringify({ data: {} });
      }
      throw new Error(`Unexpected GraphQL query: ${query}`);
    }
    if (options?.input) {
      const body: unknown = JSON.parse(options.input);
      written.push(body);
      // Answer like GitHub: the created comment or review, with its author and link.
      return JSON.stringify({
        id: 42,
        user: { login: "reviewer" },
        html_url: "https://github.com/example/project/pull/12#discussion_r42",
        submitted: body,
      });
    }
    if (endpoint === "repos/example/project/pulls/12")
      return JSON.stringify({
        node_id: "PR_example",
        user: { login: "author" },
        head: { sha: head },
        base: { sha: base },
      });
    if (endpoint === "user") return JSON.stringify({ login: "me" });
    if (endpoint === "repos/example/project/pulls/12/commits?per_page=100")
      return JSON.stringify([[{ sha: commit }], [{ sha: head }]]);
    if (endpoint === `repos/example/project/compare/${base}...${head}`) return "full PR diff";
    if (endpoint === `repos/example/project/commits/${commit}`) return "single commit diff";
    if (endpoint.endsWith("/comments?per_page=100"))
      return JSON.stringify([
        [{ id: 1, body: "First comment", user: { login: "author" }, html_url: "" }],
        [{ id: 2, body: "Second comment", user: { login: "author" }, html_url: "" }],
      ]);
    if (endpoint.endsWith("/reviews?per_page=100"))
      return JSON.stringify([[{ id: 3, body: "", user: { login: "author" }, html_url: "" }]]);
    throw new Error(`Unexpected fixture endpoint: ${endpoint}`);
  }

  test("full PR diffs use pinned base and head SHAs", async () => {
    // Given a PR whose head could change after metadata is fetched
    // When its full diff is loaded
    const review = await github.pullRequestDiff("example/project", 12, "all");

    // Then it uses the diff for the exact metadata SHAs
    expect(review.patch).toBe("full PR diff");
  });

  test("individual commits can be selected from paginated PR commits", async () => {
    // Given a PR with more than one page of commits
    // When one commit is selected
    const review = await github.pullRequestDiff("example/project", 12, commit);

    // Then the single-commit diff is returned with the complete commit list
    expect(review.patch).toBe("single commit diff");
    expect(review.commits.map((entry) => entry.sha)).toEqual([commit, head]);
  });

  test("Biff reports the new head when a force push removes the selected commit", async () => {
    // Given the selected commit is no longer in the PR
    const removed = "d".repeat(40);
    const heads = new Map<string, string>();
    const client = withHeadObservations(github, (alias, sha) => heads.set(alias, sha));
    // When the reader requests its diff
    await client.pullRequestDiff("example/project", 12, removed).catch((error) => {
      if (error.message !== "That commit is not in this PR. Refresh the commit list.") throw error;
    });
    // Then the client still reports the new head
    expect(heads.get("example/project/12")).toEqual(head);
  });

  test("discussion includes comments beyond the first page", async () => {
    // Given a paginated conversation
    // When discussion is loaded
    const discussion = await github.conversation("example/project", 12);

    // Then inline comments from both pages are present
    expect(discussion.inline.map((comment) => comment.id)).toEqual([1, 2]);
  });

  test("reviews preserve inline coordinates and markdown in the posted body", async () => {
    // Given a review of the current head, including an old-side comment
    const submission = {
      event: "COMMENT" as const,
      commitId: head,
      body: "Summary\n\n`code`",
      comments: [
        {
          path: "src/file.ts",
          line: 12,
          side: "LEFT" as const,
          body: "Please retain this.\nThanks!",
        },
      ],
    };

    // When the review is submitted
    await github.submitReview("example/project", 12, submission);

    // Then GitHub receives the exact reviewed commit and line coordinates
    expect(written).toEqual([
      { event: "COMMENT", commit_id: head, body: submission.body, comments: submission.comments },
    ]);
  });

  test("a push after loading the diff prevents posting stale line comments", async () => {
    // Given a review composed against an older head
    const submission = { event: "APPROVE" as const, commitId: commit, body: "", comments: [] };

    // When the review is submitted
    const result = github.submitReview("example/project", 12, submission);

    // Then submission fails without publishing anything
    await expect(result).rejects.toThrow("The PR has new commits.");
    expect(written).toEqual([]);
  });

  test("marking a file viewed uses its exact path and PR node ID", async () => {
    // Given a path with spaces and Unicode
    const path = "src/a file 日本語.ts";

    // When the file is marked viewed
    await github.setFileViewed("example/project", 12, path, true, head);

    // Then GitHub receives the personal viewed mutation for that file
    expect(written).toEqual([{ viewed: true, path, pullRequestId: "PR_example" }]);
  });

  test("unmarking a viewed file clears its GitHub mark", async () => {
    // Given a previously viewed file
    // When its viewed mark is cleared
    await github.setFileViewed("example/project", 12, "src/viewed.ts", false, head);

    // Then GitHub receives the inverse mutation
    expect(written).toEqual([
      { viewed: false, path: "src/viewed.ts", pullRequestId: "PR_example" },
    ]);
  });

  test("a stale head prevents immediate line comments", async () => {
    // Given a line comment composed before a push
    const comment = {
      path: "src/file.ts",
      line: 3,
      side: "RIGHT" as const,
      body: "Old coordinate",
    };

    // When it is submitted against the previous head
    const result = github.postInlineComment("example/project", 12, commit, comment);

    // Then GitHub publication is rejected
    await expect(result).rejects.toThrow("The PR has new commits.");
  });

  test("mentionable users come from the named repository", async () => {
    // Given a repository with GitHub mention suggestions
    // When its mentionable users are read
    const users = await github.mentionableUsers("example/project");
    // Then the repository's users and display names are returned
    expect(users).toEqual([{ login: "reviewer-hb", name: "Repository Reviewer" }]);
  });

  test("full PR context uses the merge base and both renamed paths", async () => {
    // Given a PR whose target branch has advanced beyond its merge base
    const service = new GhClient(contextFixture);

    // When a renamed file's omitted context is requested
    const result = await service.contents(
      "example/project",
      head,
      base,
      "new file.ts",
      "old file.ts",
      false,
    );

    // Then each side uses its exact path and immutable comparison revision
    expect(result).toEqual({
      oldFile: { name: "old file.ts", contents: "before\n" },
      newFile: { name: "new file.ts", contents: "after\n" },
    });
  });

  /** Reject any endpoint that uses the target branch instead of the merge base. */
  async function contextFixture(args: string[]): Promise<string> {
    if (args[2] === `repos/example/project/compare/${base}...${head}`)
      return JSON.stringify({ merge_base_commit: { sha: commit } });
    if (args[2] === `repos/example/project/contents/old%20file.ts?ref=${commit}`) return "before\n";
    if (args[2] === `repos/example/project/contents/new%20file.ts?ref=${head}`) return "after\n";
    throw new Error(`Unexpected context endpoint: ${args[2]}`);
  }

  test("inline comments include their paginated GitHub thread state", async () => {
    // Given two pages of GitHub review threads
    // When loading the conversation
    const conversation = await github.conversation("example/project", 12);

    // Then the second page's root carries the actual thread ID and permissions
    expect(conversation.inline[1].reviewThread).toEqual({
      id: "THREAD_2",
      resolved: false,
      canResolve: true,
      canReopen: true,
    });
  });

  test("resolving a thread updates GitHub's conversation state", async () => {
    // Given an open GitHub thread
    // When resolving it through its opaque GraphQL ID
    await github.setThreadResolved("example/project", 12, "THREAD_2", true);
    const conversation = await github.conversation("example/project", 12);

    // Then a fresh read shows it resolved
    expect(conversation.inline[1].reviewThread?.resolved).toBe(true);
  });

  test("a resolved GitHub thread can be reopened", async () => {
    // Given a resolved thread
    resolved = true;

    // When reopening it
    await github.setThreadResolved("example/project", 12, "THREAD_2", false);
    const conversation = await github.conversation("example/project", 12);

    // Then a fresh read shows it open
    expect(conversation.inline[1].reviewThread?.resolved).toBe(false);
  });

  test("a thread outside the selected PR cannot be resolved", async () => {
    // Given a thread ID absent from this PR
    // When attempting to resolve it
    const result = github.setThreadResolved("example/project", 12, "OTHER_THREAD", true);

    // Then no unrelated thread can be mutated
    await expect(result).rejects.toThrow("Thread not found in this PR");
  });

  test("full source for an added file has an empty old side", async () => {
    // Given a file that exists only at the PR head
    const service = new GhClient(
      fileSourceFixture(new Error("gh: Not Found (HTTP 404)"), "export const added = true;\n"),
    );

    // When its full source is loaded
    const contents = await service.contents(
      "example/project",
      head,
      base,
      "file.ts",
      "file.ts",
      false,
    );

    // Then the available source is retained with an empty old file
    expect(contents).toEqual({
      oldFile: { name: "file.ts", contents: "" },
      newFile: { name: "file.ts", contents: "export const added = true;\n" },
    });
  });

  test("full source for a deleted file has an empty new side", async () => {
    // Given a file that exists only at the merge base
    const service = new GhClient(
      fileSourceFixture("export const removed = true;\n", new Error("gh: Not Found (HTTP 404)")),
    );

    // When its full source is loaded
    const contents = await service.contents(
      "example/project",
      head,
      base,
      "file.ts",
      "file.ts",
      false,
    );

    // Then the available source is retained with an empty new file
    expect(contents).toEqual({
      oldFile: { name: "file.ts", contents: "export const removed = true;\n" },
      newFile: { name: "file.ts", contents: "" },
    });
  });

  test("source loading preserves GitHub errors other than missing paths", async () => {
    // Given a successful old-file read and a rate-limited new-file request
    const service = new GhClient(
      fileSourceFixture("before\n", new Error("gh: API rate limit exceeded (HTTP 403)")),
    );

    // When full source is requested
    const result = service.contents("example/project", head, base, "file.ts", "file.ts", false);

    // Then the failure is not treated as a deleted file
    await expect(result).rejects.toThrow("API rate limit exceeded");
  });

  test("missing source on both sides remains a failure", async () => {
    // Given a missing path or repository access denied with GitHub's 404 response
    const service = new GhClient(
      fileSourceFixture(
        new Error("gh: Not Found (HTTP 404)"),
        new Error("gh: Not Found (HTTP 404)"),
      ),
    );

    // When full source is requested
    const result = service.contents("example/project", head, base, "file.ts", "file.ts", false);

    // Then search can report the failure instead of indexing fake empty source
    await expect(result).rejects.toThrow("File not found on either side of this diff");
  });

  test("single-commit source supports an added empty file", async () => {
    // Given a valid empty file added by the selected commit
    const service = new GhClient(fileSourceFixture(new Error("gh: Not Found (HTTP 404)"), ""));

    // When source is loaded against that commit's parent
    const contents = await service.contents(
      "example/project",
      head,
      base,
      "file.ts",
      "file.ts",
      true,
    );

    // Then an empty successful response is distinct from missing source on both sides
    expect(contents).toEqual({
      oldFile: { name: "file.ts", contents: "" },
      newFile: { name: "file.ts", contents: "" },
    });
  });
  test("the inbox's conversation combines paginated replies with published reviews", async () => {
    // Given paginated discussion and a pending review
    const service = new GhClient(dashboardFixture);

    // When the inbox fetches the conversation
    const conversation = await service.conversation("example/project", 12);

    // Then distinct comment types retain their identities and pending reviews stay private
    expect(conversationActivity(conversation).map((event) => event.key)).toEqual([
      "general:1",
      "general:2",
      "inline:1",
      "review:3",
    ]);
  });

  test("dashboard check failures use GitHub's combined check status", async () => {
    // Given GitHub reports a failed check rollup
    const service = new GhClient(dashboardFixture);

    // When the dashboard loads status
    const [read] = await service.searchPullRequests("authored");

    // Then the PR is shown as failing
    expect(read.status.checks).toEqual("Failing");
  });

  test("review requests include Dependabot at the search boundary", async () => {
    // Given the GitHub command boundary
    const searches: string[] = [];
    const service = new GhClient(async (args) => {
      searches.push(...args.filter((arg) => arg.startsWith("search=")));
      return dashboardFixture(args);
    });
    // When the review queue loads
    await service.searchPullRequests("requested");
    // Then discovery does not exclude dependency updates
    expect(searches).toEqual(["search=is:pr is:open review-requested:me sort:updated-desc"]);
  });

  test("tracked reviews are fetched in batches of at most 25", async () => {
    // Given 51 known PRs whose requests have disappeared
    const batches: number[] = [];
    const service = new GhClient(async (args) => {
      const query = args.find((arg) => arg.startsWith("query="));
      if (query) batches.push([...query.matchAll(/p\d+: repository/g)].length);
      return trackedFixture(args);
    });

    // When refreshing only their explicit repository/number identities
    await service.trackedPullRequests(
      Array.from({ length: 51 }, (_, index) => `example/project/${index + 1}`),
    );

    // Then bounded GraphQL batches replace individual lookups or history searches
    expect(batches).toEqual([25, 25, 1]);
  });

  test("missing tracked PR responses are not interpreted as closed", async () => {
    // Given an inaccessible repository in an otherwise successful GitHub response
    const service = new GhClient(async (args) => {
      return args[2] === "graphql"
        ? JSON.stringify({ data: { p0: null } })
        : dashboardFixture(args);
    });

    // When checking the remembered review
    const result = service.trackedPullRequests(["example/project/12"]);

    // Then refresh fails instead of authorizing removal from the queue
    await expect(result).rejects.toThrow("Could not refresh tracked PR example/project/12");
  });

  test("tracked PRs supply the same status as discovery", async () => {
    // Given a known PR loaded without a discovery search
    const service = new GhClient(trackedFixture);

    // When the inbox refreshes the PR by its identity
    const [tracked] = await service.trackedPullRequests(["example/project/12"]);

    // Then the retained review has its current head and checks
    expect(tracked.status).toMatchObject({ head, checks: "Failing" });
  });

  test("manual recovery routes GraphQL's Dependabot author to review requests", async () => {
    // Given GitHub's GraphQL bot login without REST's [bot] suffix
    const service = new GhClient(async (args) => {
      const response = await trackedFixture(args);
      if (args[2] !== "graphql") return response;
      const result = JSON.parse(response) as {
        data: { p0: { pullRequest: { author: { login: string } } } };
      };
      result.data.p0.pullRequest.author.login = "dependabot";
      return JSON.stringify(result);
    });

    // When manually recovering a dependency PR
    const [result] = await service.trackedPullRequests(["example/project/12"]);

    // Then it returns to the shared review queue
    expect(result.tab).toBe("requested");
  });

  test("tracked merged PRs report their GitHub merge time for retention", async () => {
    // Given a PR merged before its most recent comment update
    const service = new GhClient(async (args) => {
      const response = await trackedFixture(args);
      if (args[2] !== "graphql") return response;
      const result = JSON.parse(response) as {
        data: { p0: { pullRequest: Record<string, unknown> } };
      };
      Object.assign(result.data.p0.pullRequest, {
        state: "MERGED",
        mergedAt: "2026-10-01T00:00:00Z",
        closedAt: "2026-10-01T00:00:00Z",
        updatedAt: "2026-10-20T00:00:00Z",
      });
      return JSON.stringify(result);
    });

    // When refreshing the tracked PR
    const [result] = await service.trackedPullRequests(["example/project/12"]);

    // Then later comments cannot reset the retention clock
    expect(result.mergedAt).toBe("2026-10-01T00:00:00Z");
  });

  test("the inbox discussion metadata lookup returns the current PR head", async () => {
    // Given GitHub's PR metadata
    // When discussion opens without asking for a diff snapshot
    const metadata = await github.pullRequest("example/project", 12);

    // Then pending reviews can use the current PR head
    expect(metadata).toMatchObject({ head: { sha: head } });
  });

  test("a tracked PR whose request moved to someone else is not requested of me", async () => {
    // Given a retained PR whose review request has been cleared on GitHub
    const service = new GhClient(async (args) => {
      if (args[2] !== "graphql") return trackedFixture(args);
      const response = JSON.parse(await trackedFixture(args)) as {
        data: {
          p0: {
            pullRequest: { reviewRequests: { nodes: { requestedReviewer: { login: string } }[] } };
          };
        };
      };
      response.data.p0.pullRequest.reviewRequests = {
        nodes: [{ requestedReviewer: { login: "someone-else" } }],
      };
      return JSON.stringify(response);
    });

    // When the inbox refreshes the PR by its identity
    const [tracked] = await service.trackedPullRequests(["example/project/12"]);

    // Then an old request cannot keep the PR in Todo
    expect(tracked.status.reviewRequested).toEqual(false);
  });

  test("a requested review is recognized independently of existing approval", async () => {
    // Given an approved PR requesting another review from me
    const service = new GhClient(async (args) => {
      if (args[2] !== "graphql") return trackedFixture(args);
      const response = JSON.parse(await trackedFixture(args)) as {
        data: {
          p0: {
            pullRequest: { reviewRequests: { nodes: { requestedReviewer: { login: string } }[] } };
          };
        };
      };
      response.data.p0.pullRequest.reviewRequests = {
        nodes: [{ requestedReviewer: { login: "me" } }],
      };
      return JSON.stringify(response);
    });

    // When the inbox refreshes the PR by its identity
    const [tracked] = await service.trackedPullRequests(["example/project/12"]);

    // Then approval does not cancel a newer outstanding request
    expect(tracked.status.reviewRequested).toEqual(true);
  });
  test("editing another author's comment is rejected before GitHub mutation", async () => {
    // Given another author's comment in this PR
    const service = new GhClient(async (args) => {
      if (args[2] === "user") return JSON.stringify({ login: "me" });
      if (args[2].endsWith("/comments?per_page=100"))
        return JSON.stringify([[{ id: 1, body: "Original", user: { login: "alice" } }]]);
      throw new Error("Unexpected mutation");
    });

    // When the authenticated user tries editing it
    const result = service.editOwnComment("example/project", 12, 1, "inline", "Replacement");

    // Then repository permissions cannot bypass authorship
    await expect(result).rejects.toThrow("You can only change your own comments.");
  });

  test("deleting another author's general comment is rejected", async () => {
    // Given another author's PR discussion message
    const service = new GhClient(async (args) => {
      if (args[2] === "user") return JSON.stringify({ login: "me" });
      if (args[2].endsWith("/comments?per_page=100"))
        return JSON.stringify([[{ id: 1, body: "Original", user: { login: "alice" } }]]);
      throw new Error("Unexpected mutation");
    });

    // When the authenticated user tries deleting it
    const result = service.deleteOwnComment("example/project", 12, 1, "general");

    // Then the API rejects the mutation
    await expect(result).rejects.toThrow("You can only change your own comments.");
  });

  test("a cancelled HTTP2 read recovers through a read-only HTTP1 retry", async () => {
    // Given a GitHub connection which cancels HTTP2 streams
    const service = new GhClient(async (args, options) => {
      if (args[2] !== "repos/example/project/pulls/12") throw new Error("Unexpected endpoint");
      if (!options?.env?.GODEBUG.split(",").includes("http2client=0"))
        throw new Error("stream error: stream ID 1; CANCEL; received from peer");
      return JSON.stringify({ head: { sha: head } });
    });

    // When loading the PR through the normal adapter
    const pr = await service.pullRequest("example/project", 12);

    // Then a safe HTTP1 read recovers the actual PR state
    expect(pr.head.sha).toEqual(head);
  });

  test("an older attempt recovers a later review which published its exact comments", async () => {
    // Given a later successful review containing the same comments plus a new summary
    const commentId = "22222222-2222-4222-8222-222222222222";
    const published = {
      id: 42,
      body: "Still reading, comments so far...",
      state: "COMMENTED",
      commit_id: head,
      user: { login: "me" },
      html_url: "https://github.com/review/42",
    };
    const service = new GhClient(async (args, options) => {
      if (options?.input) throw new Error("An acknowledged comment must not be published again");
      if (args[2].endsWith("/reviews?per_page=100")) return JSON.stringify([[published]]);
      if (args[2].endsWith("/comments?per_page=100"))
        return JSON.stringify([
          [
            {
              id: 101,
              body: `Same saved note.\n\n<!-- biff:${commentId}:${commentId} -->`,
              pull_request_review_id: 42,
            },
          ],
        ]);
      throw new Error(`Unexpected endpoint ${args[2]}`);
    });

    // When looking up the older summary-free attempt under its original submission ID
    const receipt = await service.findSubmittedReview(
      "example/project",
      12,
      "11111111-1111-4111-8111-111111111111",
      {
        commitId: head,
        event: "COMMENT",
        body: "",
        comments: [
          { id: commentId, path: "file.ts", line: 1, side: "RIGHT", body: "Same saved note." },
        ],
      },
    );

    // Then the existing acknowledged review fulfills that exact older intent
    expect(receipt?.id).toEqual(42);
  });

  test("published inline comments cannot acknowledge a different unsent summary", async () => {
    // Given published comments but a summary which has never reached GitHub
    const commentId = "22222222-2222-4222-8222-222222222222";
    const service = new GhClient(async (args) => {
      if (args[2].endsWith("/reviews?per_page=100"))
        return JSON.stringify([[{ id: 42, body: "Another summary.", state: "COMMENTED" }]]);
      if (args[2].endsWith("/comments?per_page=100"))
        return JSON.stringify([
          [
            {
              id: 101,
              body: `Same saved note.\n\n<!-- biff:${commentId}:${commentId} -->`,
              pull_request_review_id: 42,
            },
          ],
        ]);
      throw new Error(`Unexpected endpoint ${args[2]}`);
    });

    // When looking for a receipt for the unsent summary and those comments
    const receipt = await service.findSubmittedReview(
      "example/project",
      12,
      "11111111-1111-4111-8111-111111111111",
      {
        commitId: head,
        event: "COMMENT",
        body: "Do not drop this summary.",
        comments: [
          { id: commentId, path: "file.ts", line: 1, side: "RIGHT", body: "Same saved note." },
        ],
      },
    );

    // Then partial publication does not acknowledge the unsent words
    expect(receipt).toEqual(undefined);
  });

  test("receipt recovery cannot acknowledge edited comment words", async () => {
    // Given an existing publication of an earlier version of the same comment
    const commentId = "22222222-2222-4222-8222-222222222222";
    const service = new GhClient(async (args) => {
      if (args[2].endsWith("/reviews?per_page=100"))
        return JSON.stringify([[{ id: 42, body: "", state: "COMMENTED" }]]);
      if (args[2].endsWith("/comments?per_page=100"))
        return JSON.stringify([
          [
            {
              id: 101,
              body: `The earlier words.\n\n<!-- biff:${commentId}:${commentId} -->`,
              pull_request_review_id: 42,
            },
          ],
        ]);
      throw new Error(`Unexpected endpoint ${args[2]}`);
    });

    // When checking whether the edited comment was published
    const receipt = await service.findSubmittedReview(
      "example/project",
      12,
      "11111111-1111-4111-8111-111111111111",
      {
        commitId: head,
        event: "COMMENT",
        body: "",
        comments: [
          {
            id: commentId,
            path: "file.ts",
            line: 1,
            side: "RIGHT",
            body: "The edited words, still unsent.",
          },
        ],
      },
    );

    // Then an identity match alone cannot acknowledge unsent text
    expect(receipt).toEqual(undefined);
  });

  test("published comments do not acknowledge an unmet approval outcome", async () => {
    // Given a commented review that has not approved the PR
    const commentId = "22222222-2222-4222-8222-222222222222";
    const service = new GhClient(async (args) => {
      if (args[2].endsWith("/reviews?per_page=100"))
        return JSON.stringify([[{ id: 42, body: "", state: "COMMENTED" }]]);
      if (args[2].endsWith("/comments?per_page=100"))
        return JSON.stringify([
          [
            {
              id: 101,
              body: `Same note.\n\n<!-- biff:${commentId}:${commentId} -->`,
              pull_request_review_id: 42,
            },
          ],
        ]);
      throw new Error(`Unexpected endpoint ${args[2]}`);
    });

    // When checking an approval containing those same words
    const receipt = await service.findSubmittedReview(
      "example/project",
      12,
      "11111111-1111-4111-8111-111111111111",
      {
        commitId: head,
        event: "APPROVE",
        body: "",
        comments: [{ id: commentId, path: "file.ts", line: 1, side: "RIGHT", body: "Same note." }],
      },
    );

    // Then a publication without the requested outcome is not success
    expect(receipt).toEqual(undefined);
  });

  test("the authenticated identity stays fixed until a new server instance resolves it", async () => {
    // Given the identity resolved at startup
    let login = "first-account";
    const service = new GhClient(async () => JSON.stringify({ login }));
    await service.viewer();

    // When gh's selected account changes before the server restarts
    login = "second-account";

    // Then the running service continues using its startup identity
    expect(await service.viewer()).toEqual("first-account");
  });

  test("a new server instance resolves the current gh account", async () => {
    // Given the account selected by gh before startup
    const service = new GhClient(async () => JSON.stringify({ login: "current-account" }));

    // When startup resolves the authenticated identity
    const login = await service.viewer();

    // Then it uses gh's account instead of a cached PR's viewer
    expect(login).toEqual("current-account");
  });

  test("the PR status lookup returns normalized indicators without loading the diff", async () => {
    // Given a standalone status lookup and no inbox or diff fixture
    const service = new GhClient(statusFixture("ERROR"));

    // When the header's status is read from GitHub
    const status = await service.status("example/project", 12);

    // Then it exposes the normalized summary
    expect(status).toEqual({
      head,
      reviewDecision: "REVIEW_REQUIRED",
      checks: "Failing",
      reviewRequested: false,
    });
  });

  test("a paired read returns the status while the overview is still loading", async () => {
    // Given GitHub holds the overview but can answer the status request
    const held = Promise.withResolvers<string>();
    const { client } = pairedFixture(held.promise);
    // When Biff requests both resources
    const pair = client.overviewAndStatus("example/project", 12);
    try {
      // Then the caller can read the original status before the overview arrives
      expect(await pair.status).toMatchObject({ head, checks: "Failing" });
    } finally {
      held.resolve(JSON.stringify({ head: { sha: commit } }));
      await pair.overview;
    }
  });

  test("a paired read reports only the overview head when a push separates the reads", async () => {
    // Given GitHub shows an older head in the status
    const overview = Promise.resolve(JSON.stringify({ head: { sha: commit } }));
    const { client, heads } = pairedFixture(overview);
    // When both requests finish
    const pair = client.overviewAndStatus("example/project", 12);
    await Promise.all([pair.overview, pair.status]);
    // Then the client reports just the overview's head for Ask AI
    expect(heads).toEqual([commit]);
  });

  test("a paired read reports the status head when the overview fails late", async () => {
    // Given GitHub has returned only the status
    const held = Promise.withResolvers<string>();
    const { client, heads } = pairedFixture(held.promise);
    const pair = client.overviewAndStatus("example/project", 12);
    await pair.status;
    // When the overview fails
    held.reject(new Error("Overview unavailable"));
    await Promise.allSettled([pair.overview, pair.status]);
    // Then the client has reported the status head
    expect(heads).toEqual([head]);
  });

  test("partial GraphQL errors do not masquerade as successful PR status", async () => {
    // Given GitHub could not read status
    const service = new GhClient(async (args) =>
      args[2] === "user"
        ? JSON.stringify({ login: "me" })
        : JSON.stringify({ errors: [{ message: "Status unavailable" }] }),
    );

    // When the header requests status
    const result = service.status("example/project", 12);

    // Then no approval or passing status is invented
    await expect(result).rejects.toThrow("Status unavailable");
  });

  test("removing my review request preserves other reviewers, teams, and approvals", async () => {
    // Given an outstanding request with different login casing beside other reviewers and an existing approval
    const remote = {
      state: "open",
      requested_reviewers: [{ login: "Me" }, { login: "other" }],
      requested_teams: [{ slug: "backend" }],
      reviews: [{ user: "me", state: "APPROVED" }],
    };
    const service = new GhClient(async (args, options) => {
      if (args[2] === "user") return JSON.stringify({ login: "me" });
      if (args[2] === "repos/example/project/pulls/12") return JSON.stringify(remote);
      if (args[2] !== "repos/example/project/pulls/12/requested_reviewers" || args[4] !== "DELETE")
        throw new Error("Unexpected GitHub write");
      const body = JSON.parse(options!.input!) as { reviewers: string[] };
      remote.requested_reviewers = remote.requested_reviewers.filter(
        (reviewer) =>
          !body.reviewers.some((login) => login.toLowerCase() === reviewer.login.toLowerCase()),
      );
      return JSON.stringify(remote);
    });

    // When I remove my outstanding request
    await service.removeReviewRequest("example/project", 12);

    // Then only my individual request is removed
    expect(remote).toEqual({
      state: "open",
      requested_reviewers: [{ login: "other" }],
      requested_teams: [{ slug: "backend" }],
      reviews: [{ user: "me", state: "APPROVED" }],
    });
  });

  test("removing an already absent review request requires no GitHub write", async () => {
    // Given the request was already cleared by a review or an earlier interrupted archive
    const service = new GhClient(async (args, options) => {
      if (options?.input) throw new Error("An absent request must not be removed again");
      return args[2] === "user"
        ? JSON.stringify({ login: "me" })
        : JSON.stringify({ state: "open", requested_reviewers: [{ login: "other" }] });
    });

    // When archive retries the removal
    const result = service.removeReviewRequest("example/project", 12);

    // Then the absent request is already satisfied
    await expect(result).resolves.toBeUndefined();
  });

  test("closed PRs can be archived without changing GitHub reviewers", async () => {
    // Given a closed PR whose reviewer list is no longer actionable
    const service = new GhClient(async (args, options) => {
      if (options?.input) throw new Error("Closed PRs must not receive reviewer writes");
      return args[2] === "user"
        ? JSON.stringify({ login: "me" })
        : JSON.stringify({ state: "closed", requested_reviewers: [{ login: "me" }] });
    });

    // When the closed PR is archived
    const result = service.removeReviewRequest("example/project", 12);

    // Then there is no outstanding request to clear
    await expect(result).resolves.toBeUndefined();
  });

  test("reviewer removal reports GitHub permission failures", async () => {
    // Given GitHub allows reading the request but not removing it
    const service = new GhClient(async (args, options) => {
      if (options?.input) throw new Error("Resource not accessible (HTTP 403)");
      return args[2] === "user"
        ? JSON.stringify({ login: "me" })
        : JSON.stringify({ state: "open", requested_reviewers: [{ login: "me" }] });
    });

    // When archive attempts the removal
    const result = service.removeReviewRequest("example/project", 12);

    // Then the caller can keep the failed save visible for retry
    await expect(result).rejects.toThrow("Resource not accessible (HTTP 403)");
  });

  test("discovery uses smaller pages without expanding its hundred-PR window", async () => {
    // Given GitHub reports more than a hundred matching PRs
    const service = new GhClient(async (args) => {
      if (args[2] === "user") return JSON.stringify({ login: "me" });
      const query = args.find((arg) => arg.startsWith("query="))!;
      if (!query.includes("first: 25")) throw new Error("Discovery must use bounded pages");
      const offset = Number(args.find((arg) => arg.startsWith("cursor="))?.slice(7) ?? 0);
      const fixture = JSON.parse(await dashboardFixture(args)) as {
        data: { search: { nodes: Record<string, unknown>[] } };
      };
      return JSON.stringify({
        data: {
          search: {
            nodes: Array.from({ length: 25 }, (_, index) => ({
              ...fixture.data.search.nodes[0],
              number: offset + index + 1,
            })),
            pageInfo: { hasNextPage: true, endCursor: String(offset + 25) },
          },
        },
      });
    });
    // When the queue is discovered
    const prs = await service.searchPullRequests("authored");
    // Then all four pages are represented, but older matching PRs are not scanned
    expect(prs.map((read) => read.pr.number)).toEqual(
      Array.from({ length: 100 }, (_, index) => index + 1),
    );
  });

  test("overlapping search pages do not duplicate a PR", async () => {
    // Given updated sorting moves a PR across a search page boundary
    const service = new GhClient(async (args) => {
      if (args[2] === "user") return JSON.stringify({ login: "me" });
      const laterPage = args.includes("cursor=next");
      const fixture = JSON.parse(await dashboardFixture(args)) as {
        data: { search: { nodes: Record<string, unknown>[] } };
      };
      return JSON.stringify({
        data: {
          search: {
            nodes: [fixture.data.search.nodes[0]],
            pageInfo: { hasNextPage: !laterPage, endCursor: "next" },
          },
        },
      });
    });
    // When both pages load
    const prs = await service.searchPullRequests("authored");
    // Then the same PR appears only once
    expect(prs.map((read) => read.pr.number)).toEqual([12]);
  });

  test("a transient gateway failure retries a safe read before returning an error", async () => {
    // Given one failed read followed by successful GitHub metadata
    let attempts = 0;
    const service = new GhClient(async () => {
      if (++attempts === 1) throw new Error("gh: HTTP 502");
      return JSON.stringify({ head: { sha: head } });
    });
    // When loading the PR
    const pr = await service.pullRequest("example/project", 12);
    // Then the caller receives the real metadata instead of a transient outage
    expect(pr.head.sha).toEqual(head);
  });

  test("server retries use increasing delays rather than immediate repeated calls", async () => {
    // Given a persistently unavailable read endpoint
    const service = new GhClient(async () => {
      throw new Error("gh: HTTP 502");
    });
    // When the bounded retry budget is exhausted
    await service.pullRequest("example/project", 12).catch(() => undefined);
    // Then retry delays grow while retaining a small jitter allowance
    expect(retryDelays.map((delay) => Math.floor(delay / 1000))).toEqual([1, 2]);
  });

  test("persistent gateway failures name the operation after three attempts", async () => {
    // Given GitHub fails every attempt
    const service = new GhClient(async () => {
      throw new Error("gh: HTTP 502");
    });
    // When the read cannot recover
    const result = service.pullRequest("example/project", 12);
    // Then failure keeps useful operation context rather than only gh's raw error
    await expect(result).rejects.toThrow(
      "Read GitHub repos/example/project/pulls/12: gh: HTTP 502",
    );
  });

  test("permission failures are not retried as transient outages", async () => {
    // Given an authenticated request without repository permission
    let attempts = 0;
    const service = new GhClient(async () => {
      attempts++;
      throw new Error("gh: Forbidden (HTTP 403)");
    });
    // When the PR is requested
    await service.pullRequest("example/project", 12).catch(() => undefined);
    // Then only one request is made
    expect(attempts).toEqual(1);
  });

  test("a gateway error never automatically repeats a comment publication", async () => {
    // Given GitHub may have accepted a comment before its gateway failed
    let writes = 0;
    const service = new GhClient(async (args, options) => {
      if (!options?.input) throw new Error("Unexpected read");
      writes++;
      throw new Error("gh: HTTP 502");
    });
    // When publication returns an uncertain failure
    await service.postComment("example/project", 12, "Please check this").catch(() => undefined);
    // Then read-retry policy does not duplicate the write
    expect(writes).toEqual(1);
  });

  test("marking a file viewed after a newer push changes nothing", async () => {
    // Given the reader reviewed an older head than GitHub's
    const older = "c".repeat(40);
    // When the file is marked viewed for that head
    await github.setFileViewed("example/project", 12, "src/viewed.ts", true, older);
    // Then GitHub receives no mutation
    expect(written).toEqual([]);
  });

  test("Biff reports the new head when it skips an outdated Viewed mark", async () => {
    // Given the reader reviewed an older commit
    const heads = new Map<string, string>();
    const client = withHeadObservations(github, (alias, sha) => heads.set(alias, sha));
    // When Biff checks the head before marking the file
    await client.setFileViewed("example/project", 12, "src/viewed.ts", true, commit);
    // Then the client reports the current head
    expect(heads.get("example/project/12")).toEqual(head);
  });

  test("Biff reports the new head when the inbox requests an outdated diff", async () => {
    // Given a push changed the PR since the inbox loaded it
    const heads = new Map<string, string>();
    const client = withHeadObservations(github, (alias, sha) => heads.set(alias, sha));
    // When Biff checks the old head before fetching the diff
    await client.verifiedPrDiff("example/project", 12, commit).catch((error) => {
      if (error.message !== "PR changed while refreshing follow-ups; retrying on the next refresh")
        throw error;
    });
    // Then the client reports the new head
    expect(heads.get("example/project/12")).toEqual(head);
  });

  test("an outstanding review request is dated by GitHub's latest request for me", async () => {
    // Given a tracked PR that requests my review
    const service = new GhClient(async (args) => {
      if (args[2] !== "graphql") return trackedFixture(args);
      const query = args.find((arg) => arg.startsWith("query="))!;
      // And whose timeline requested me at 10:00 and 12:00, and someone else at 13:00
      if (query.includes("timelineItems"))
        return JSON.stringify({
          data: {
            p0: {
              pullRequest: {
                timelineItems: {
                  nodes: [
                    { createdAt: "2026-11-06T10:00:00Z", requestedReviewer: { login: "me" } },
                    { createdAt: "2026-11-06T12:00:00Z", requestedReviewer: { login: "Me" } },
                    { createdAt: "2026-11-06T13:00:00Z", requestedReviewer: { login: "other" } },
                  ],
                },
              },
            },
          },
        });
      const response = JSON.parse(await trackedFixture(args)) as {
        data: { p0: { pullRequest: { reviewRequests: unknown } } };
      };
      response.data.p0.pullRequest.reviewRequests = {
        nodes: [{ requestedReviewer: { login: "me" } }],
      };
      return JSON.stringify(response);
    });
    // When the inbox refreshes the PR by its identity
    const [tracked] = await service.trackedPullRequests(["example/project/12"]);
    // Then the request is dated by my latest request
    expect(tracked.status.reviewRequestedAt).toEqual(Date.parse("2026-11-06T12:00:00Z"));
  });

  test("open PRs include every page of the repository's list", async () => {
    // Given open PRs on two GitHub response pages
    const service = new GhClient(async (args) => {
      if (
        args[2] !== "repos/example/project/pulls?state=open&per_page=100" ||
        !args.includes("--paginate")
      )
        throw new Error("Expected paginated open PRs");
      const pull = (number: number) => ({
        number,
        user: { login: "author" },
        head: { sha: head, ref: "feature", repo: null },
        base: { sha: base, ref: "main" },
      });
      return JSON.stringify([[pull(10)], [pull(20)]]);
    });
    // When the open PRs are read
    const pulls = await service.openPullRequests("example/project");
    // Then the later page's PR is included
    expect(pulls.map((pr) => pr.number)).toEqual([10, 20]);
  });

  test("a Viewed mark that GitHub rejects fails the push", async () => {
    // Given GitHub answers the Viewed mutation with a GraphQL error
    const service = new GhClient(async (args) => {
      if (args[2] === "repos/example/project/pulls/12")
        return JSON.stringify({ node_id: "PR_example", head: { sha: head } });
      return JSON.stringify({ errors: [{ message: "Path not found in this PR" }] });
    });
    // When the file is marked viewed
    const result = service.setFileViewed("example/project", 12, "src/viewed.ts", true, head);
    // Then the push fails with GitHub's error
    await expect(result).rejects.toThrow("Path not found in this PR");
  });

  test("mention suggestions retry a gateway failure", async () => {
    // Given GitHub fails the first mention read with a gateway error
    let reads = 0;
    const service = new GhClient(async () => {
      if (++reads === 1) throw new Error("gh: HTTP 502");
      const users = [{ login: "reviewer-hb", name: "Repository Reviewer" }];
      return JSON.stringify([{ data: { repository: { mentionableUsers: { nodes: users } } } }]);
    });
    // When the repository's mentionable users are read
    const users = await service.mentionableUsers("example/project");
    // Then the retry returns them
    expect(users).toEqual([{ login: "reviewer-hb", name: "Repository Reviewer" }]);
  });

  test("a PR's file sources share one merge base read", async () => {
    // Given GitHub's compare answer, which counts how often it is asked
    const sources = fileSourceFixture("before\n", "after\n");
    let compares = 0;
    const service = new GhClient(async (args) => {
      if (args[2].includes("/compare/")) compares++;
      return sources(args);
    });
    // When the PR's source is loaded twice, as it is for each of a large PR's files
    await service.contents("example/project", head, base, "file.ts", "file.ts", false);
    await service.contents("example/project", head, base, "file.ts", "file.ts", false);
    // Then GitHub resolves the merge base once
    expect(compares).toBe(1);
  });

  test("a comparison names each changed file's status and blob at head", async () => {
    // Given a compare answer with a changed file and a submodule that has no blob SHA
    const service = new GhClient(async () =>
      JSON.stringify({
        merge_base_commit: { sha: commit },
        files: [
          { filename: "file.ts", status: "modified", sha: "d".repeat(40) },
          { filename: "vendor/lib", status: "modified", sha: null },
        ],
      }),
    );
    // When the PR's comparison is read
    const comparison = await service.comparison("example/project", head, base, false);
    // Then only the file with a blob has an identity
    expect(comparison).toEqual({
      before: commit,
      blobs: { "file.ts": `modified:${"d".repeat(40)}` },
    });
  });

  test("GitHub's implicit review for a standalone comment cannot acknowledge a review", async () => {
    // Given GitHub grouped an immediate post under an empty COMMENTED review
    const service = inlineReview("");
    // When the reader tries to submit that comment in a review
    const result = service.findSubmittedReview(
      "example/project",
      12,
      crypto.randomUUID(),
      inlineSubmission(),
      true,
    );
    // Then the reader must refresh without recording a completed review
    await expect(result).rejects.toThrow("Refresh");
  });

  test("a marked review with only inline comments can acknowledge an earlier attempt", async () => {
    // Given Biff submitted the comment in a later review without a visible summary
    const service = inlineReview("\n\n<!-- biff:abc:abc -->");
    // When a retry checks for a matching submission
    const result = await service.findSubmittedReview(
      "example/project",
      12,
      crypto.randomUUID(),
      inlineSubmission(),
      true,
    );
    // Then GitHub's marked review confirms the submission
    expect(result?.id).toEqual(42);
  });

  test("a summary-free review retains its receipt if GitHub trims the leading newlines", async () => {
    // Given GitHub returned only the hidden marker
    const service = inlineReview("<!-- biff:abc:abc -->");
    // When a retry looks for the review
    const result = await service.findSubmittedReview("example/project", 12, "abc");
    // Then Biff recovers the original review
    expect(result?.id).toEqual(42);
  });

  test("a receipt survives CRLF paragraph breaks and trailing whitespace", async () => {
    // Given GitHub returned the summary with Windows line endings
    const service = inlineReview("Summary.\r\n\r\n<!-- biff:abc:abc --> \r\n");
    // When a retry looks for the review
    const result = await service.findSubmittedReview("example/project", 12, "abc");
    // Then Biff recovers the original review
    expect(result?.id).toEqual(42);
  });

  test("a quoted marker does not count as the review receipt", async () => {
    // Given the summary quotes another review's marker
    const service = inlineReview("> <!-- biff:abc:abc -->");
    // When a retry looks for the original review
    const result = await service.findSubmittedReview("example/project", 12, "abc");
    // Then the quoted text cannot acknowledge the submission
    expect(result).toEqual(undefined);
  });

  test("an earlier approval cannot acknowledge a new head with the same comments", async () => {
    // Given GitHub holds an approval of the previous head
    const service = inlineReview("", "APPROVED");
    // When Biff checks a fresh approval of a different commit
    const result = service.findSubmittedReview(
      "example/project",
      12,
      crypto.randomUUID(),
      { ...inlineSubmission(), commitId: commit, event: "APPROVE" },
      true,
    );
    // Then the reader must refresh before approving the new head
    await expect(result).rejects.toThrow("Refresh");
  });
});

/** GitHub returns the same review state for a standalone post and an explicit inline-only review. */
function inlineReview(body: string, state = "COMMENTED"): GhClient {
  return new GhClient(async (args) => {
    if (args[2].endsWith("/reviews?per_page=100"))
      return JSON.stringify([[{ id: 42, body, state, commit_id: head }]]);
    if (args[2].endsWith("/comments?per_page=100"))
      return JSON.stringify([
        [{ id: 101, body: "Note.\n\n<!-- biff:def:def -->", pull_request_review_id: 42 }],
      ]);
    throw new Error(`Unexpected endpoint ${args[2]}`);
  });
}

/** An explicit review with one comment and no summary. */
function inlineSubmission() {
  return {
    commitId: head,
    event: "COMMENT" as const,
    body: "",
    comments: [{ id: "def", path: "file.ts", line: 1, side: "RIGHT" as const, body: "Note." }],
  };
}

/** Model gh's JSON boundary, including overlapping IDs in separate comment collections. */
async function dashboardFixture(args: string[]): Promise<string> {
  // The conversation's thread resolutions; this PR has none.
  if (args[2] === "graphql" && args.some((arg) => arg.includes("reviewThreads(")))
    return JSON.stringify([
      { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } },
    ]);
  if (args[2] === "graphql")
    return JSON.stringify({
      data: {
        search: {
          nodes: [
            {
              number: 12,
              title: "A PR",
              url: "https://github.com/example/project/pull/12",
              repository: { nameWithOwner: "example/project" },
              author: { login: "author" },
              isDraft: false,
              updatedAt: "2026-10-18",
              headRefOid: head,
              reviewDecision: "APPROVED",
              commits: {
                nodes: [
                  {
                    commit: {
                      author: { user: { login: "author" } },
                      statusCheckRollup: { state: "FAILURE" },
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    });
  if (args[2] === "user") return JSON.stringify({ login: "me" });
  const user = { login: "author" };
  if (args[2].includes("/issues/"))
    return JSON.stringify([
      [{ id: 1, user, created_at: "2026-10-18" }],
      [{ id: 2, user, created_at: "2026-10-19" }],
    ]);
  if (args[2].includes("/comments?"))
    return JSON.stringify([[{ id: 1, user, created_at: "2026-10-19" }]]);
  if (args[2].includes("/reviews?"))
    return JSON.stringify([
      [
        { id: 3, user, submitted_at: "2026-10-19", state: "APPROVED" },
        { id: 4, user, state: "PENDING" },
      ],
    ]);
  throw new Error(`Unexpected dashboard request: ${args.join(" ")}`);
}

/** Let the test control the overview while GitHub answers the status request immediately. */
function pairedFixture(overview: Promise<string>) {
  const status = statusFixture("ERROR");
  const github = new GhClient((args) =>
    args[2] === "repos/example/project/pulls/12" ? overview : status(args),
  );
  const heads: string[] = [];
  const client = withHeadObservations(github, (_, sha) => heads.push(sha));
  return { client, heads };
}

/** Model GitHub's review decision and head check rollup for a direct PR lookup. */
function statusFixture(checks: string) {
  return async function run(args: string[]): Promise<string> {
    if (args[2] === "user") return JSON.stringify({ login: "me" });
    if (args[2] !== "graphql") throw new Error(`Unexpected status request: ${args.join(" ")}`);
    return JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            headRefOid: head,
            reviewDecision: "REVIEW_REQUIRED",
            reviewRequests: { nodes: [] },
            commits: {
              nodes: [
                {
                  commit: {
                    author: { user: { login: "author" } },
                    statusCheckRollup: { state: checks },
                  },
                },
              ],
            },
          },
        },
      },
    });
  };
}

/** Return explicit PR lookups using the same summary/status data as search results. */
async function trackedFixture(args: string[]): Promise<string> {
  if (args[2] !== "graphql") return dashboardFixture(args);
  const query = args.find((arg) => arg.startsWith("query="))!;
  const fixture = JSON.parse(await dashboardFixture(args)) as {
    data: { search: { nodes: Record<string, unknown>[] } };
  };
  const data = Object.fromEntries(
    [...query.matchAll(/p(\d+): repository[^\n]+?pullRequest\(number: (\d+)\)/g)].map((match) => [
      `p${match[1]}`,
      { pullRequest: { ...fixture.data.search.nodes[0], number: Number(match[2]), state: "OPEN" } },
    ]),
  );
  return JSON.stringify({ data });
}

/** Return immutable source or gh's stderr failures at the command boundary. */
function fileSourceFixture(oldContents: string | Error, newContents: string | Error) {
  return async function run(args: string[]): Promise<string> {
    if (args[2] === `repos/example/project/compare/${base}...${head}`)
      return JSON.stringify({ merge_base_commit: { sha: commit } });
    if (args[2] === `repos/example/project/commits/${head}`)
      return JSON.stringify({ parents: [{ sha: commit }] });
    const contents =
      args[2] === `repos/example/project/contents/file.ts?ref=${commit}`
        ? oldContents
        : args[2] === `repos/example/project/contents/file.ts?ref=${head}`
          ? newContents
          : new Error(`Unexpected source endpoint: ${args[2]}`);
    if (contents instanceof Error) throw contents;
    return contents;
  };
}
