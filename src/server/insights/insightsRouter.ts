import { type } from "arktype";
import { runActive, type Discussion } from "../../shared/discussions/discussion";
import { reviewAlias } from "../../shared/reviewAlias";
import { createThread } from "../discussions/discussionActions";
import {
  editVersion,
  hasSubmittedMessage,
  newMessage,
  updateDiscussion,
} from "../discussions/discussionThreads";
import { procedure, router } from "../trpc/init";
import { PullRequestRef } from "../trpc/refs";
import { CommentText, CommitSha, RequiredSubmissionId } from "../trpc/schemas";

const Thread = type({ pr: PullRequestRef, threadId: "0 < string <= 200" });
const Run = Thread.and({ runId: "0 < string <= 200" });

/** Private questions use the same discussion and live updates as local comments. */
export const insightsRouter = router({
  ask: procedure
    .input(
      type({
        pr: PullRequestRef,
        path: CommentText,
        side: "'LEFT' | 'RIGHT'",
        line: "number.integer > 0",
        "endLine?": "number.integer > 0",
        commitId: CommitSha,
        baseCommitId: CommitSha,
        body: CommentText,
        ...RequiredSubmissionId,
      }),
    )
    .mutation(async (options): Promise<Discussion> => {
      const { services } = options.ctx;
      const input = options.input;
      const pr = input.pr;
      const runId = crypto.randomUUID();
      const result = await createThread(services, { ...pr, alias: reviewAlias(pr) }, input, {
        runId,
      });
      services.agentRuns.start(pr, result, runId);
      return result;
    }),

  reply: procedure
    .input(Thread.and({ body: CommentText, ...RequiredSubmissionId }))
    .mutation(async (options): Promise<Discussion> => {
      const { services } = options.ctx;
      const { pr, threadId, body, submissionId } = options.input;
      const id = crypto.randomUUID();
      const result = await updateDiscussion(services.storage, reviewAlias(pr), (discussion) => {
        const thread = discussion.threads.find((entry) => entry.id === threadId);
        if (thread?.kind !== "insight") throw new Error("AI thread not found.");
        if (hasSubmittedMessage(discussion.threads, submissionId, thread)) return;
        if (thread.run && runActive(thread.run))
          throw new Error("Wait for this answer or cancel it first.");
        thread.messages.push(newMessage("user", body, editVersion(discussion), submissionId));
        thread.resolved = false;
        thread.run = { id, questionId: submissionId, status: "queued" };
      });
      services.agentRuns.start(pr, result, id);
      return result;
    }),

  retry: procedure.input(Run).mutation(async (options): Promise<Discussion> => {
    const { services } = options.ctx;
    const { pr, threadId, runId } = options.input;
    const id = crypto.randomUUID();
    const result = await updateDiscussion(services.storage, reviewAlias(pr), (discussion) => {
      const thread = discussion.threads.find((entry) => entry.id === threadId);
      if (thread?.run?.id !== runId) return;
      if (runActive(thread.run) || thread.run.status === "completed")
        throw new Error("This run cannot be retried.");
      thread.run = { id, questionId: thread.run.questionId, status: "queued" };
    });
    services.agentRuns.start(pr, result, id);
    return result;
  }),

  cancel: procedure.input(Run).mutation((options): Promise<Discussion> => {
    const { pr, threadId, runId } = options.input;
    return options.ctx.services.agentRuns.cancel(pr, threadId, runId);
  }),
});
