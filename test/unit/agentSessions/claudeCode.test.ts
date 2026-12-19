import { describe, expect, test } from "bun:test";
import { askClaude } from "../../../src/server/agentSessions/claudeCode";

describe("claudeCode", () => {
  test("rejects API-key authentication", async () => {
    // Given Claude Code would bill an API key
    const auth = JSON.stringify({ loggedIn: true, authMethod: "api_key" });
    // When the reader asks a question
    const result = askClaude(
      "/tmp/opencode",
      "Why?",
      new AbortController().signal,
      async () => auth,
    );
    // Then the reader must log in with their plan
    await expect(result).rejects.toThrow("subscription");
  });

  test("reports Claude's error instead of posting it as an answer", async () => {
    // Given Claude Code accepts the subscription but rejects the turn
    const auth = JSON.stringify({
      loggedIn: true,
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      subscriptionType: "team",
    });
    const error = JSON.stringify({ is_error: true, result: "Usage limit reached" });
    // When the reader asks a question
    const result = askClaude("/tmp/opencode", "Why?", new AbortController().signal, async (args) =>
      args.includes("auth") ? auth : error,
    );
    // Then the run fails with the provider's explanation
    await expect(result).rejects.toThrow("Usage limit reached");
  });
});
