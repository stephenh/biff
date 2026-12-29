import { describe, expect, test } from "bun:test";
import { feedbackSummary } from "../../../src/integrations/feedback";
import type { ReviewMessage, ReviewThread } from "../../../src/shared/discussions/discussion";

describe("feedback", () => {
  test("the summary shows where the reader commented and what they wrote", () => {
    // Given a thread with one new comment that spans two lines
    const threads = [thread("a.ts", 12, [message("user", "Rename this\nto limit", 1)])];
    // When Biff summarizes it for the conversation
    const summary = feedbackSummary(threads, 0);
    // Then one line has the location and the text
    expect(summary).toEqual("Biff comment on a.ts:12: Rename this to limit");
  });

  test("the summary of a reply leaves out messages that the agent already handled", () => {
    // Given a thread whose first comment the agent answered
    const threads = [
      thread("a.ts", 12, [
        message("user", "Rename this", 1),
        message("agent", "To what?", 2),
        message("user", "To limit", 3),
      ]),
    ];
    // When Biff summarizes the reader's reply
    const summary = feedbackSummary(threads, 1);
    // Then it has only the reply
    expect(summary).toEqual("Biff comment on a.ts:12: To limit");
  });

  test("the summary counts several new comments and shows the latest", () => {
    // Given new comments in two threads, with the later one listed first
    const threads = [
      thread("b.ts", 3, [message("user", "Delete this", 2)]),
      thread("a.ts", 12, [message("user", "Rename this", 1)]),
    ];
    // When Biff summarizes them
    const summary = feedbackSummary(threads, 0);
    // Then it has the count and the later comment
    expect(summary).toEqual("2 Biff comments, latest on b.ts:3: Delete this");
  });

  test("the summary says that threads changed when the reader wrote nothing new", () => {
    // Given a thread that the reader resolved after the agent handled its comment
    const threads = [thread("a.ts", 12, [message("user", "Rename this", 1)])];
    // When Biff summarizes the change
    const summary = feedbackSummary(threads, 1);
    // Then it doesn't repeat the old comment
    expect(summary).toEqual("Biff threads updated");
  });
});

/** A Biff thread on one line of `path`. */
function thread(path: string, line: number, messages: ReviewMessage[]): ReviewThread {
  return {
    id: crypto.randomUUID(),
    kind: "biff",
    anchor: { path, line, endLine: line, side: "RIGHT", commitId: "a".repeat(40), excerpt: "" },
    resolved: false,
    humanChangeVersion: messages.at(-1)!.sequence,
    messages,
  };
}

/** A message that the discussion saved at version `sequence`. */
function message(author: "user" | "agent", body: string, sequence: number): ReviewMessage {
  return { id: crypto.randomUUID(), author, body, sequence, createdAt: "2026-12-29T00:00:00Z" };
}
