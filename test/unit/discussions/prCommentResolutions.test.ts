import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createApi } from "../../../src/server/daemon/api";
import { FakeGitHub } from "../../fakes/FakeGitHub";
import { Storage } from "../../../src/server/database/storage";
import { importConversation } from "../../../src/server/pullRequests/conversationImport";
import { storeSummary } from "../../../src/server/pullRequests/prs";
import { updateConversationRefreshedAt } from "../../../src/server/stores/prStore";
import { isCommentResolved } from "../../../src/shared/discussions/commentActivity";
import type { GitHubComment } from "../../../src/shared/discussions/githubComments";
import { createCaller } from "../../../src/server/trpc/router";
import { apiClient } from "../../support/apiClient";
import { testServices } from "../../support/testServices";

describe("prCommentResolutions", () => {
  let storage: Storage;
  let api: ReturnType<typeof createApi>;
  let caller: ReturnType<typeof createCaller>;
  const comments: GitHubComment[] = [
    { id: 1, body: "Linear issue", user: { login: "linear-code[bot]" }, html_url: "" },
    { id: 2, body: "Audit passed", user: { login: "homebound-team-bot" }, html_url: "" },
    { id: 3, body: "Preview", user: { login: "homebound-team-bot" }, html_url: "" },
    { id: 4, body: "Question", user: { login: "alice" }, html_url: "" },
  ];

  beforeEach(() => {
    storage = new Storage(":memory:");
    storeSummary(storage.db, {
      number: 1,
      title: "PR",
      url: "https://github.com/example/repo/pull/1",
      repository: { nameWithOwner: "example/repo" },
      author: { login: "me" },
      isDraft: false,
      updatedAt: "today",
    });
    importConversation(
      storage.db,
      "example/repo/1",
      { comments, inline: [], reviews: [] },
      Date.now(),
    );
    updateConversationRefreshedAt(storage.db, "example/repo/1", Date.now());
    // GitHub holds the same general comments.
    const github = new FakeGitHub();
    github.login = "me";
    github.open("example/repo/1", { author: "me" }).activity.conversation = {
      comments,
      inline: [],
      reviews: [],
    };
    const services = testServices(storage, github, "me");
    api = createApi(services);
    // Resolution writes still go over HTTP; the saved conversation is read through its procedure.
    caller = createCaller(services);
  });
  afterEach(async () => {
    await storage.close();
  });

  it("defaults automated PR comments to resolved without collapsing human comments", () => {
    // Given the three automated comments and one human comment
    // When deriving their initial Biff resolution
    const resolved = comments.map(isCommentResolved);

    // Then only automated comments start collapsed
    expect(resolved).toEqual([true, true, true, false]);
  });

  it("retains an explicit bot reopen when the conversation is fetched again", async () => {
    // Given an automatically resolved bot comment
    // When reopening it through Biff's API
    await apiClient(api).pr.resolveComment.mutate({
      pr: { repo: "example/repo", number: 1 },
      id: 1,
      resolved: false,
    });
    importConversation(
      storage.db,
      "example/repo/1",
      { comments, inline: [], reviews: [] },
      Date.now(),
    );
    const conversation = (await caller.pr.conversation({ pr: { repo: "example/repo", number: 1 } }))
      .data!;

    // Then the saved reopen overrides its automatic default
    expect(conversation.comments.map(isCommentResolved)).toEqual([false, true, true, false]);
  });

  it("persists a human comment's resolution", async () => {
    // Given an unresolved human comment
    // When resolving it through Biff's API
    await apiClient(api).pr.resolveComment.mutate({
      pr: { repo: "example/repo", number: 1 },
      id: 4,
      resolved: true,
    });
    const conversation = (await caller.pr.conversation({ pr: { repo: "example/repo", number: 1 } }))
      .data!;

    // Then fetching the conversation returns the durable choice
    expect(conversation.comments.find((comment) => comment.id === 4)?.biffResolved).toBe(true);
  });

  it("rejects comments outside the requested PR", async () => {
    // Given no comment with this ID in the PR
    // When a caller tries to resolve it
    const resolving = apiClient(api).pr.resolveComment.mutate({
      pr: { repo: "example/repo", number: 1 },
      id: 999,
      resolved: true,
    });

    // Then the API rejects the unrelated comment
    await expect(resolving).rejects.toThrow("Comment not found in this PR");
  });
});
