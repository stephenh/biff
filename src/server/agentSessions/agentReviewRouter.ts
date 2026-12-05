import { type } from "arktype";
import { replyToThread, resolveLocalThread } from "../discussions/discussionActions";
import { prepareLocalReview } from "../reviews/prepareLocalReview";
import { CommentText, RequiredSubmissionId } from "../trpc/schemas";
import { procedure, router } from "../trpc/init";
import type { ReviewSession } from "../../shared/reviewSession";

/** One agent review session, by the UUID `biff review start` printed. */
const SessionRef = type({ id: /^[a-f0-9-]{36}$/ });

/** A filesystem path, revision, bookmark, or host session name sent by the CLI. */
const Text = type("string.nonblank").and("string <= 65000");

/** A review's `humanSequence`, which agents wait past and acknowledge. */
const Sequence = "number.integer >= 0";

/** A thread in the session's review. */
const ThreadRef = SessionRef.and({ threadId: "0 < string <= 200" });

/**
 * Agent review sessions: a coding agent's live review of its own working copy.
 *
 * `biff review` (the CLI that agents run) and the OpenCode plugin call these, and the browser's
 * collaboration view follows `updates`. The reader comments through the review's ordinary discussion
 * procedures; each change they make stamps the review's `humanSequence`, which agents wait on and acknowledge.
 */
export const agentReviewRouter = router({
  /** Unfinished sessions, and finished ones with unacknowledged feedback, in a working copy (by ID or root path). */
  list: procedure
    .input(type({ workspace: Text }))
    .query(async (options): Promise<ReviewSession[]> => {
      // The OpenCode plugin knows only its root path; resolve it at this boundary.
      const workspace = (await options.ctx.services.workspaces.list()).find(
        (entry) => entry.id === options.input.workspace || entry.path === options.input.workspace,
      );
      return workspace ? options.ctx.services.agentSessions.list(workspace.id) : [];
    }),

  /**
   * Register the working copy at `path` and start (or resume) a session for this `agentSession`.
   *
   * Without `revision` or `bookmark`, the session reviews the working copy, not an inferred parent bookmark.
   */
  start: procedure
    .input(type({ path: Text, "revision?": Text, "bookmark?": Text, "agentSession?": Text }))
    .mutation(async (options): Promise<ReviewSession> => {
      const input = options.input;
      const services = options.ctx.services;
      if (input.revision !== undefined && input.bookmark !== undefined)
        throw new Error("Choose a revision or a bookmark, not both.");
      const workspace = await services.workspaces.add(input.path);
      // An omitted target uses the browser's unbookmarked scope so its comments reach this agent.
      const snapshot =
        input.revision === undefined || input.revision === "@"
          ? await services.workspaces.bookmarkReview(workspace.id, input.bookmark ?? "")
          : await services.workspaces.review(workspace.id, input.revision);
      return options.ctx.services.agentSessions.start(
        await prepareLocalReview(services.storage, snapshot, services.github, services.workspaces),
        input.agentSession ?? "",
      );
    }),

  /** The session as saved. */
  get: procedure
    .input(SessionRef)
    .query((options): Promise<ReviewSession> =>
      options.ctx.services.agentSessions.get(options.input.id),
    ),

  /**
   * Long-poll for the reader's changes after `after` (default: the acknowledged sequence).
   *
   * Answers within about 25 seconds even with no news, so callers simply ask again.
   */
  wait: procedure
    .input(SessionRef.and({ "after?": Sequence }))
    .query((options): Promise<ReviewSession> => {
      const after = options.input.after;
      return options.ctx.services.agentSessions.wait(
        options.input.id,
        (review) => review.humanSequence > (after ?? review.acknowledged),
        options.signal ?? new AbortController().signal,
      );
    }),

  /**
   * The session now, and again whenever it changes, such as a refreshed snapshot, until it finishes.
   *
   * The browser shows the review's threads from its own discussion stream, so a discussion change
   * alone doesn't send the session again.
   */
  updates: procedure
    .input(SessionRef)
    .subscription(async function* (options): AsyncGenerator<ReviewSession> {
      const sessions = options.ctx.services.agentSessions;
      const signal = options.signal ?? new AbortController().signal;
      let sent: string | undefined;
      while (!signal.aborted) {
        const review = await sessions.wait(
          options.input.id,
          (current) => current.updatedAt !== sent,
          signal,
        );
        // A wait that times out returns the session the browser already has.
        if (review.updatedAt !== sent) yield review;
        sent = review.updatedAt;
        if (review.finished) return;
      }
    }),

  /** Capture the working copy again so the session shows the agent's latest edits. */
  refresh: procedure.input(SessionRef).mutation((options): Promise<ReviewSession> => {
    const services = options.ctx.services;
    return options.ctx.services.agentSessions.refresh(options.input.id, async (previous) => {
      // Older agent sessions did not record inference, but their bookmark ranges were
      // always selected automatically at startup. Let those sessions follow edits too.
      const loaded = previous.tip
        ? await services.workspaces.bookmarkReview(
            previous.workspace.id,
            previous.bookmark,
            previous.changes,
            undefined,
            previous.followWorkingCopy ?? true,
          )
        : await services.workspaces.review(previous.workspace.id, "@");
      return prepareLocalReview(services.storage, loaded, services.github, services.workspaces);
    });
  }),

  /** Record that the agent has handled the reader's changes up to `sequence`, a `humanSequence` it received. */
  acknowledge: procedure
    .input(SessionRef.and({ sequence: Sequence }))
    .mutation((options): Promise<ReviewSession> =>
      options.ctx.services.agentSessions.acknowledge(options.input.id, options.input.sequence),
    ),

  /** Close the session; it stays readable but accepts no more agent replies. */
  finish: procedure
    .input(SessionRef)
    .mutation((options): Promise<ReviewSession> =>
      options.ctx.services.agentSessions.finish(options.input.id),
    ),

  /**
   * The agent's reply to a thread in the session's review, which reopens it.
   *
   * It doesn't wake the agent. A retried `submissionId` adds nothing.
   */
  reply: procedure
    .input(ThreadRef.and({ body: CommentText, ...RequiredSubmissionId }))
    .mutation(async (options): Promise<ReviewSession> => {
      const input = options.input;
      const sessions = options.ctx.services.agentSessions;
      await replyToThread(
        options.ctx.services.storage,
        sessions.openAlias(input.id),
        input.threadId,
        input.body,
        input.submissionId,
        "agent",
      );
      return sessions.get(input.id);
    }),

  /** The agent resolves or reopens a thread; that reads none of the reader's messages. */
  resolve: procedure
    .input(ThreadRef.and({ resolved: "boolean" }))
    .mutation(async (options): Promise<ReviewSession> => {
      const input = options.input;
      const sessions = options.ctx.services.agentSessions;
      await resolveLocalThread(
        options.ctx.services.storage,
        options.ctx.services.github,
        sessions.openAlias(input.id),
        input.threadId,
        input.resolved,
        [],
        "agent",
      );
      return sessions.get(input.id);
    }),
});
