import { type } from "arktype";
import { replyToThread, resolveBiffThread } from "../discussions/discussionActions";
import { prepareLocalReview } from "../reviews/prepareLocalReview";
import { CommentText, RequiredSubmissionId } from "../trpc/schemas";
import { procedure, router, stopSignal } from "../trpc/init";
import type { AgentSession } from "../../shared/agentSession";

/** One agent session, by the UUID `biff review start` printed. */
const SessionRef = type({ id: /^[a-f0-9-]{36}$/ });

/** A filesystem path, revision, bookmark, or host session name sent by the CLI. */
const Text = type("string.nonblank").and("string <= 65000");

/** A review's `humanChangeVersion`, which agents wait past and acknowledge. */
const HumanChangeVersion = "number.integer >= 0";

/** A thread in the session's review. */
const ThreadRef = SessionRef.and({ threadId: "0 < string <= 200" });

/**
 * Agent sessions: a coding agent's live review of its own working copy.
 *
 * `biff review` (the CLI that agents run) and the OpenCode plugin call these, and the browser's
 * collaboration view follows `updates`. The reader comments through the review's ordinary discussion
 * procedures. Each change they make records the discussion version it commits as the review's
 * `humanChangeVersion`, which agents wait past and acknowledge.
 */
export const agentSessionsRouter = router({
  dashboard: procedure.query((options) =>
    options.ctx.services.agentSessions.dashboard(options.ctx.services.workingCopies),
  ),

  /** Unfinished sessions, and finished ones with unacknowledged feedback, in a working copy (by ID or root path). */
  list: procedure
    .input(type({ workingCopy: Text }))
    .query(async (options): Promise<AgentSession[]> => {
      // The OpenCode plugin knows only its root path; resolve it at this boundary.
      const workingCopy = (await options.ctx.services.workingCopies.list()).find(
        (entry) =>
          entry.id === options.input.workingCopy || entry.path === options.input.workingCopy,
      );
      return workingCopy ? options.ctx.services.agentSessions.list(workingCopy.id) : [];
    }),

  /**
   * Register the working copy at `path` and start (or resume) a session for this `agentSession`.
   *
   * Without `revision` or `bookmark`, the session reviews the working copy, not an inferred parent bookmark.
   */
  start: procedure
    .input(type({ path: Text, "revision?": Text, "bookmark?": Text, "agentSession?": Text }))
    .mutation(async (options): Promise<AgentSession> => {
      const input = options.input;
      const services = options.ctx.services;
      if (input.revision !== undefined && input.bookmark !== undefined)
        throw new Error("Choose a revision or a bookmark, not both.");
      const workingCopy = await services.workingCopies.add(input.path);
      // An omitted target uses the browser's unbookmarked scope so its comments reach this agent.
      const snapshot =
        input.revision === undefined || input.revision === "@"
          ? await services.workingCopies.bookmarkSnapshot(workingCopy.id, input.bookmark ?? "")
          : await services.workingCopies.revisionSnapshot(workingCopy.id, input.revision);
      return options.ctx.services.agentSessions.start(
        await prepareLocalReview(
          services.storage,
          snapshot,
          services.github,
          services.workingCopies,
        ),
        input.agentSession ?? "",
      );
    }),

  /** The session as saved. */
  get: procedure
    .input(SessionRef)
    .query((options): Promise<AgentSession> =>
      options.ctx.services.agentSessions.get(options.input.id),
    ),

  /**
   * Long-poll for the reader's changes after `after` (default: the acknowledged version).
   *
   * Answers within about 25 seconds even with no news, so callers simply ask again.
   */
  wait: procedure
    .input(SessionRef.and({ "after?": HumanChangeVersion }))
    .query((options): Promise<AgentSession> => {
      const after = options.input.after;
      return options.ctx.services.agentSessions.wait(
        options.input.id,
        (session) => session.humanChangeVersion > (after ?? session.acknowledged),
        stopSignal(options),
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
    .subscription(async function* (options): AsyncGenerator<AgentSession> {
      const sessions = options.ctx.services.agentSessions;
      const signal = stopSignal(options);
      let sent: string | undefined;
      while (!signal.aborted) {
        const session = await sessions.wait(
          options.input.id,
          (current) => current.updatedAt !== sent,
          signal,
        );
        // A wait that times out returns the session the browser already has.
        if (session.updatedAt !== sent) yield session;
        sent = session.updatedAt;
        if (session.finished) return;
      }
      // End the stream without tRPC's "return" event, so the browser reconnects; see `discussionUpdates`.
      signal.throwIfAborted();
    }),

  /** Capture the working copy again so the session shows the agent's latest edits. */
  refresh: procedure.input(SessionRef).mutation((options): Promise<AgentSession> => {
    const services = options.ctx.services;
    return options.ctx.services.agentSessions.refresh(options.input.id, async (previous) => {
      // Older agent sessions did not record inference, but their bookmark ranges were
      // always selected automatically at startup. Let those sessions follow edits too.
      const loaded = previous.tip
        ? await services.workingCopies.bookmarkSnapshot(
            previous.workingCopy.id,
            previous.bookmark,
            previous.changes,
            undefined,
            previous.followWorkingCopy ?? true,
          )
        : await services.workingCopies.revisionSnapshot(previous.workingCopy.id, "@");
      return prepareLocalReview(services.storage, loaded, services.github, services.workingCopies);
    });
  }),

  /**
   * Record that the agent handled the reader's changes up to `version`, a `humanChangeVersion` it
   * received.
   */
  acknowledge: procedure
    .input(SessionRef.and({ version: HumanChangeVersion }))
    .mutation((options): Promise<AgentSession> =>
      options.ctx.services.agentSessions.acknowledge(options.input.id, options.input.version),
    ),

  /** Close the session; it stays readable but accepts no more agent replies. */
  finish: procedure
    .input(SessionRef)
    .mutation((options): Promise<AgentSession> =>
      options.ctx.services.agentSessions.finish(options.input.id),
    ),

  /**
   * The agent's reply to a thread in the session's review, which reopens it.
   *
   * It doesn't wake the agent. A retried `submissionId` adds nothing.
   */
  reply: procedure
    .input(ThreadRef.and({ body: CommentText, ...RequiredSubmissionId }))
    .mutation(async (options): Promise<AgentSession> => {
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
    .mutation(async (options): Promise<AgentSession> => {
      const input = options.input;
      const sessions = options.ctx.services.agentSessions;
      await resolveBiffThread(
        options.ctx.services,
        sessions.openAlias(input.id),
        input.threadId,
        input.resolved,
        [],
        "agent",
      );
      return sessions.get(input.id);
    }),
});
