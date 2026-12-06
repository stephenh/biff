import { reviewIdFor } from "../../support/reviewIds";
import {
  markCommentsRead,
  commentReadsByAlias,
} from "../../../src/server/discussions/commentReads";
import { describe, expect, it } from "bun:test";
import {
  conversationActivity,
  relevantComments,
  commentReadKey,
  isAutoReadAuthor,
} from "../../../src/shared/discussions/commentActivity";
import { autoReadComments } from "../../../src/server/discussions/commentReads";
import { Storage } from "../../../src/server/database/storage";
import type { Conversation } from "../../../src/shared/types";
import { GhClient } from "../../../src/server/github/githubClient";
import { createCaller } from "../../../src/server/trpc/router";
import { stopServices } from "../../../src/server/daemon/services";
import { testServices } from "../../support/testServices";

describe("commentActivity", () => {
  it("persists bot receipts alongside existing human receipts", async () => {
    // Given a saved human receipt and newly loaded bot comments
    const storage = new Storage(":memory:");
    await markCommentsRead(storage, reviewIdFor(storage, "example/repo/1"), ["general:9"]);

    try {
      // When the backend acknowledges automatic comments twice
      await autoReadComments(storage, "example/repo/1", conversationActivity(discussion()));
      await autoReadComments(storage, "example/repo/1", conversationActivity(discussion()));

      // Then a fresh store reader sees deduplicated durable receipts
      expect(commentReadsByAlias(storage, "example/repo/1")).toEqual([
        "general:9",
        "general:1",
        "general:3",
        "general:4",
      ]);
    } finally {
      await storage.close();
    }
  });

  it("uses persisted receipts to exclude bots while keeping human feedback unread", async () => {
    // Given bot bookkeeping alongside human feedback on the reader's PR
    const storage = new Storage(":memory:");
    const events = conversationActivity(discussion());

    try {
      // When the backend loads the discussion and its receipts
      await autoReadComments(storage, "example/repo/1", events);
      const reads = new Set(commentReadsByAlias(storage, "example/repo/1"));

      // Then ordinary receipt membership leaves only the human comment unread
      expect(
        relevantComments(events, "author", "author")
          .filter((event) => !reads.has(commentReadKey(event)))
          .map((event) => event.key),
      ).toEqual(["general:2"]);
    } finally {
      await storage.close();
    }
  });
  it("loading a conversation makes bot receipts available through the read API", async () => {
    // Given the PR procedures over in-memory SQLite and a stubbed GitHub discussion
    const storage = new Storage(":memory:");
    const github = new GhClient(async (args) => {
      if (args[2] === "user") return JSON.stringify({ login: "author" });
      if (args[2] === "graphql") {
        if (args.some((arg) => arg.includes("reviewThreads(")))
          return JSON.stringify([
            { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } },
          ]);
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewDecision: "",
                reviewRequests: { nodes: [] },
                commits: { nodes: [] },
              },
            },
          },
        });
      }
      if (args[2] === "repos/example/repo/pulls/1")
        return JSON.stringify({
          number: 1,
          title: "PR",
          body: "",
          html_url: "",
          user: { login: "author" },
          draft: false,
          state: "open",
          head: { sha: "head", ref: "feature" },
          base: { sha: "base", ref: "main" },
        });
      return JSON.stringify([args[2].includes("/issues/") ? discussion().comments : []]);
    });
    const services = testServices(storage, github);
    const caller = createCaller(services);

    try {
      // When the background refresh admitted by the cold read imports the bot messages
      await caller.pr.conversation({ pr: { repo: "example/repo", number: 1 } });
      await services.prReads.drain();
      const reads = commentReadsByAlias(storage, "example/repo/1");

      // Then consumers receive ordinary persisted read receipts
      expect(reads).toEqual(["general:1", "general:3", "general:4"]);
    } finally {
      await stopServices(services);
    }
  });

  it("matches configured auto-read authors regardless of case", () => {
    // Given a configured author with GitHub login casing
    const login = "Greptile-Apps[bot]";
    // When classifying the author
    const autoRead = isAutoReadAuthor(login);
    // Then the configured author is still acknowledged automatically
    expect(autoRead).toBe(true);
  });

  it("does not auto-read unlisted bots or similar author names", () => {
    // Given authors outside the configured allowlist
    const logins = ["review[bot]", "greptile-apps", "greptile-apps[bot]-other"];
    // When classifying the authors
    const autoRead = logins.filter(isAutoReadAuthor);
    // Then none are acknowledged automatically
    expect(autoRead).toEqual([]);
  });
});

/** Keep human feedback beside auto-read bots to verify per-message receipts. */
function discussion(): Conversation {
  return {
    inline: [],
    reviews: [],
    comments: [
      { id: 1, body: "Linked Linear issue", user: { login: "linear-code[bot]" }, html_url: "" },
      { id: 2, body: "Please check this", user: { login: "teammate" }, html_url: "" },
      { id: 3, body: "Audit report", user: { login: "homebound-team-bot" }, html_url: "" },
      { id: 4, body: "Review findings", user: { login: "greptile-apps[bot]" }, html_url: "" },
    ],
  };
}
