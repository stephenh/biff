import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { updateInterruptedRuns } from "../../../src/server/agentSessions/agentRunStore";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { Storage } from "../../../src/server/database/storage";
import { readDiscussion } from "../../../src/server/discussions/discussionThreads";
import { createCaller } from "../../../src/server/trpc/router";
import { FakeGitHub } from "../../fakes/FakeGitHub";
import { testServices } from "../../support/testServices";

const pr = { repo: "example/project", number: 12 };
const alias = "example/project/12";
const question = {
  pr,
  path: "file.ts",
  side: "RIGHT" as const,
  line: 1,
  commitId: "a".repeat(40),
  baseCommitId: "b".repeat(40),
  body: "Why did this change?",
  submissionId: crypto.randomUUID(),
};

describe("insights", () => {
  let services: Services;
  let api: ReturnType<typeof createCaller>;

  beforeEach(async () => {
    const github = new FakeGitHub();
    github.open(alias, {
      head: question.commitId,
      base: question.baseCommitId,
      changedFiles: 1,
      patch:
        "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n",
      files: {
        [question.commitId]: { "file.ts": "new\n" },
        [question.baseCommitId]: { "file.ts": "old\n" },
      },
    });
    services = testServices(new Storage(":memory:"), github);
    api = createCaller(services);
    await api.pr.openDiff({ pr });
    await api.review.discussion({ review: pr });
  });
  afterEach(async () => {
    await stopServices(services);
  });

  test("a lost response leaves one question and one answer", async () => {
    // Given a question whose response never reached the browser
    await api.insights.ask(question);
    // When the browser submits the same question again
    await api.insights.ask(question);
    await services.agentRuns.drain();
    // Then the saved conversation has one turn
    expect((await api.review.discussion({ review: pr })).threads).toMatchObject([
      {
        kind: "insight",
        insightKind: "question",
        messages: [{ body: question.body }, { author: "agent", body: "Claude's answer" }],
        run: { status: "completed" },
      },
    ]);
  });

  test("the local thread publisher rejects private conversations", async () => {
    // Given a private conversation
    const thread = (await api.insights.ask(question)).threads[0];
    // When a caller tries to publish it as a local thread
    const publish = api.review.publishThread({ review: pr, threadId: thread.id });
    // Then the server refuses before sending any messages
    await expect(publish).rejects.toThrow("Only Biff threads");
  });

  test("private questions and follow-ups leave the coding agent's feedback version unchanged", async () => {
    // Given an answered question
    const thread = (await api.insights.ask(question)).threads[0];
    await services.agentRuns.drain();
    // When the reviewer asks a follow-up
    await api.insights.reply({
      pr,
      threadId: thread.id,
      body: "Where?",
      submissionId: crypto.randomUUID(),
    });
    await services.agentRuns.drain();
    // Then the feedback version is unchanged
    expect((await readDiscussion(services.storage, alias)).humanChangeVersion).toEqual(0);
  });

  test("retrying a failed turn answers the original question", async () => {
    // Given a failed agent invocation
    services.agentRuns.execute = async () => {
      throw new Error("Offline");
    };
    const thread = (await api.insights.ask(question)).threads[0];
    await services.agentRuns.drain();
    // And the provider is available again
    services.agentRuns.execute = async () => ({ body: "Recovered" });
    // When the reader retries the failed run
    await api.insights.retry({ pr, threadId: thread.id, runId: thread.run!.id });
    await services.agentRuns.drain();
    // Then the thread has just the original question and the successful answer
    expect(
      (await api.review.discussion({ review: pr })).threads[0].messages.map((m) => m.body),
    ).toEqual([question.body, "Recovered"]);
  });

  test("a cancelled turn ignores a late answer", async () => {
    // Given an agent that has yet to answer
    const answer = Promise.withResolvers<{ body: string }>();
    services.agentRuns.execute = () => answer.promise;
    const thread = (await api.insights.ask(question)).threads[0];
    // When the reader cancels just before Claude returns
    await api.insights.cancel({ pr, threadId: thread.id, runId: thread.run!.id });
    answer.resolve({ body: "Late answer" });
    await services.agentRuns.drain();
    // Then the cancelled question stays unanswered
    expect((await api.review.discussion({ review: pr })).threads[0]).toMatchObject({
      run: { status: "cancelled" },
      messages: [{ body: question.body }],
    });
  });

  test("a pending comment cannot take a private message's ID", async () => {
    // Given an answered question
    await api.insights.ask(question);
    await services.agentRuns.drain();
    // When a pending comment reuses the question's message ID
    const result = api.pr.savePendingReview({
      pr,
      commitId: question.commitId,
      version: 1,
      body: "",
      comments: [
        {
          id: question.submissionId,
          path: question.path,
          side: question.side,
          line: 1,
          body: "Other text",
        },
      ],
    });
    // Then the write fails before it can move the question out of its thread
    await expect(result).rejects.toThrow("another thread");
  });

  test("a retry cannot turn an ordinary local comment into a question", async () => {
    // Given a saved local note
    await api.review.createThread({ review: pr, ...question });
    // When the same submission ID arrives as a private question
    const result = api.insights.ask(question);
    // Then Biff reports the conflict instead of claiming Claude received it
    await expect(result).rejects.toThrow("another comment");
  });

  test("marks unfinished questions as interrupted after restart", async () => {
    // Given a turn that was still running when the daemon stopped
    const started = Promise.withResolvers<void>();
    services.agentRuns.execute = async (turn) => {
      await turn.ready();
      started.resolve();
      await new Promise<void>((resolve) =>
        turn.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      throw new Error("Stopped");
    };
    await api.insights.ask(question);
    await started.promise;
    await services.agentRuns.stop();
    // When the next listener recovers unfinished work
    updateInterruptedRuns(services.storage.db);
    // Then the question remains unanswered until the reader retries it
    expect((await api.review.discussion({ review: pr })).threads[0]).toMatchObject({
      run: { status: "interrupted" },
      messages: [{ body: question.body }],
    });
  });

  test("a follow-up sees only its own conversation on a shared revision", async () => {
    // Given two independent questions about the same line
    const first = (await api.insights.ask(question)).threads[0];
    await api.insights.ask({
      ...question,
      body: "Unrelated question",
      submissionId: crypto.randomUUID(),
    });
    await services.agentRuns.drain();
    // When the reader follows up and Claude repeats the context it received
    services.agentRuns.execute = async (turn) => ({
      body: turn.thread.messages.map((message) => message.body).join("\n"),
    });
    await api.insights.reply({
      pr,
      threadId: first.id,
      body: "Where?",
      submissionId: crypto.randomUUID(),
    });
    await services.agentRuns.drain();
    // Then the first thread's messages are in order with no text from the second
    const discussion = await api.review.discussion({ review: pr });
    expect(discussion.threads[0].messages.at(-1)?.body).toEqual(
      `${question.body}\nClaude's answer\nWhere?`,
    );
  });
});
