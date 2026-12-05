import { describe, expect, it } from "bun:test";
import type { ReviewThread } from "../../../src/shared/discussions/discussion";
import { localLineThread } from "../../../src/client/discussions/LocalThreadDialog";

describe("localLineThread", () => {
  it("asks the reader to read only messages somebody else wrote", () => {
    // Given a thread the reader started and the agent answered
    const thread = localThread();

    // When it is shown in the line-comment UI
    const line = localLineThread(thread, options());

    // Then only the agent's message needs reading
    expect(line.readKeys).toEqual(["local:m2"]);
  });

  it("labels each message with the caller's author name", () => {
    // Given a thread the reader started and the agent answered
    const thread = localThread();

    // When it is shown with names that mark the reader's own messages
    const line = localLineThread(thread, {
      ...options(),
      author: (message) => (message.author === "agent" ? "Agent" : "You"),
    });

    // Then each comment carries its author's label and ownership
    expect(line.comments).toMatchObject([
      { id: 1, readKey: "local:m1", own: true, user: { login: "You" } },
      { id: 2, readKey: "local:m2", own: false, user: { login: "Agent" } },
    ]);
  });

  it("links a published message to GitHub", () => {
    // Given a thread whose first message was published to the PR
    const thread = localThread();
    thread.messages[0].published = {
      pr: "acme/app/12",
      id: 7,
      url: "https://github.com/acme/app/pull/12#discussion_r7",
      publishedAt: "2026-01-01T00:00:00Z",
    };

    // When it is shown in the line-comment UI
    const line = localLineThread(thread, options());

    // Then only the published message links to GitHub
    expect(line.comments.map((comment) => comment.html_url)).toEqual([
      "https://github.com/acme/app/pull/12#discussion_r7",
      "",
    ]);
  });
});

function options(): Parameters<typeof localLineThread>[1] {
  return {
    id: "local:t1",
    location: { path: "src/app.ts", line: 3, side: "RIGHT" },
    canResolve: true,
    author: (message) => message.author,
  };
}

function localThread(): ReviewThread {
  return {
    id: "t1",
    anchor: {
      path: "src/app.ts",
      line: 3,
      side: "RIGHT",
      endLine: 3,
      commitId: "head",
      excerpt: "const value = 1;",
    },
    resolved: false,
    humanSequence: 1,
    messages: [
      { id: "m1", author: "user", body: "Why 1?", createdAt: "2026-01-01T00:00:00Z", sequence: 1 },
      { id: "m2", author: "agent", body: "Fixed.", createdAt: "2026-01-01T00:01:00Z", sequence: 2 },
    ],
  };
}
