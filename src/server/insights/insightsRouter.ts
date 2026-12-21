import { type } from "arktype";
import type { Discussion } from "../../shared/discussions/discussion";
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
    .mutation((options): Promise<Discussion> => options.ctx.services.agentRuns.ask(options.input)),

  reply: procedure
    .input(Thread.and({ body: CommentText, ...RequiredSubmissionId }))
    .mutation((options): Promise<Discussion> =>
      options.ctx.services.agentRuns.reply(options.input),
    ),

  retry: procedure.input(Run).mutation((options): Promise<Discussion> => {
    const { pr, threadId, runId } = options.input;
    return options.ctx.services.agentRuns.retry(pr, threadId, runId);
  }),

  cancel: procedure.input(Run).mutation((options): Promise<Discussion> => {
    const { pr, threadId, runId } = options.input;
    return options.ctx.services.agentRuns.cancel(pr, threadId, runId);
  }),
});
