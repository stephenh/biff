import { describe, expect, it } from "bun:test";
import type { ReviewThread } from "../../../src/shared/discussions/discussion";
import { biffLineThread, messageAuthor } from "../../../src/client/discussions/BiffThreadDialog";

describe("biffLineThread", () => {
  it("asks the reader to read only messages somebody else wrote", () => {
    // Given a thread the reader started and the agent answered
    const thread = biffThread();

    // When it is shown in the line-comment UI
    const line = biffLineThread(thread, options());

    // Then only the agent's message needs reading
    expect(line.readKeys).toEqual(["local:m2"]);
  });

  it("labels messages from the reader and the local agent", () => {
    // Given a thread the reader started and the agent answered
    const thread = biffThread();

    // When the reader opens the thread
    const line = biffLineThread(thread, options());

    // Then each comment carries its author's label and ownership
    expect(line.comments).toMatchObject([
      { id: 1, readKey: "local:m1", own: true, user: { login: "You" } },
      { id: 2, readKey: "local:m2", own: false, user: { login: "Agent" } },
    ]);
  });

  it("links a published message to GitHub", () => {
    // Given a thread whose first message was published to the PR
    const thread = biffThread();
    thread.messages[0].published = {
      pr: "acme/app/12",
      id: 7,
      url: "https://github.com/acme/app/pull/12#discussion_r7",
      publishedAt: "2026-01-01T00:00:00Z",
    };

    // When it is shown in the line-comment UI
    const line = biffLineThread(thread, options());

    // Then only the published message links to GitHub
    expect(line.comments.map((comment) => comment.html_url)).toEqual([
      "https://github.com/acme/app/pull/12#discussion_r7",
      "",
    ]);
  });

  it("reads another person's GitHub reply under the key its GitHub thread uses", () => {
    // Given a published thread that alice answered on GitHub
    const thread = repliedThread();

    // When the reader sees it in the line-comment UI
    const line = biffLineThread(thread, { ...options(), viewer: "reviewer" });

    // Then alice's reply needs reading under its GitHub key, as the inbox counts it
    expect(line.readKeys).toEqual(["local:m2", "github:8"]);
  });

  it("treats only the reader's messages as their own", () => {
    // Given a published thread that alice answered on GitHub
    const thread = repliedThread();

    // When the reader sees it in the line-comment UI
    const line = biffLineThread(thread, { ...options(), viewer: "reviewer" });

    // Then the reader's published root is theirs, and the agent's and alice's messages aren't
    expect(line.comments.map((comment) => comment.own)).toEqual([true, false, false]);
  });

  it("names another person's GitHub reply by their login", () => {
    // Given a published thread that alice answered on GitHub
    const thread = repliedThread();

    // When the reader sees its authors
    const authors = thread.messages.map((message) => messageAuthor(message, "reviewer"));

    // Then only the reader's own message says "You"
    expect(authors).toEqual(["You", "Agent", "alice"]);
  });

  it("marks a private question as busy while Claude answers", () => {
    // Given a private question that Claude is reviewing
    const thread = biffThread();
    thread.kind = "insight";
    thread.run = { id: "run1", questionId: "m1", status: "running" };
    // When Biff displays the thread in the diff
    const line = biffLineThread(thread, options());
    // Then the marker shows that work is in progress
    expect(line.marker).toMatchObject({ type: "ai", label: "AI · Thinking", busy: true });
  });

  it("marks a private question as failed when Claude cannot answer", () => {
    // Given a private question that Claude could not answer
    const thread = biffThread();
    thread.kind = "insight";
    thread.run = { id: "run1", questionId: "m1", status: "failed" };
    // When Biff displays the thread in the diff
    const line = biffLineThread(thread, options());
    // Then the marker distinguishes a failed attempt from an answer
    expect(line.marker).toMatchObject({ type: "ai", label: "AI · Failed", busy: false });
  });
});

function options(): Parameters<typeof biffLineThread>[1] {
  return {
    id: "local:t1",
    location: { path: "src/app.ts", line: 3, side: "RIGHT" },
    canResolve: true,
  };
}

function biffThread(): ReviewThread {
  return {
    id: "t1",
    kind: "biff",
    anchor: {
      path: "src/app.ts",
      line: 3,
      side: "RIGHT",
      endLine: 3,
      commitId: "head",
      excerpt: "const value = 1;",
    },
    resolved: false,
    humanChangeVersion: 1,
    messages: [
      { id: "m1", author: "user", body: "Why 1?", createdAt: "2026-01-01T00:00:00Z", sequence: 1 },
      { id: "m2", author: "agent", body: "Fixed.", createdAt: "2026-01-01T00:01:00Z", sequence: 2 },
    ],
  };
}

/** The reader's published root, the agent's answer, and alice's GitHub reply, as imported. */
function repliedThread(): ReviewThread {
  const thread = biffThread();
  thread.messages[0].login = "Reviewer";
  thread.messages[0].published = {
    pr: "acme/app/12",
    id: 7,
    url: "https://github.com/acme/app/pull/12#discussion_r7",
    publishedAt: "2026-01-01T00:00:00Z",
  };
  thread.messages.push({
    id: "m3",
    author: "user",
    login: "alice",
    body: "Zero works too.",
    createdAt: "2026-01-01T00:02:00Z",
    sequence: 3,
    published: {
      pr: "acme/app/12",
      id: 8,
      url: "https://github.com/acme/app/pull/12#discussion_r8",
      publishedAt: "2026-01-01T00:02:00Z",
    },
  });
  return thread;
}
