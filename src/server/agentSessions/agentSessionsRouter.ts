import { type } from "arktype";
import { replyToThread, resolveBiffThread } from "../reviews/reviewThreadActions";
import { prepareLocalReview } from "../reviews/prepareLocalReview";
import { CommentText, RequiredSubmissionId } from "../trpc/schemas";
import { procedure, router, stopSignal } from "../trpc/init";
import type { AgentSession, SessionSummary } from "../../shared/agentSessions/agentSessions";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import type { PullRequestRef as PullRequestRefValue } from "../../shared/reviews/reviews";
import type { Services } from "../daemon/services";
import { findOrCreateReview, recordPullRequest } from "../reviews/reviews";
import { PullRequestRef } from "../trpc/refs";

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

  /** Unfinished sessions, and finished ones with unacknowledged feedback, in every working copy. */
  list: procedure.query((options): SessionSummary[] => options.ctx.services.agentSessions.list()),

  /**
   * Register the working copy at `path` and start (or resume) a session for this `agentSession`.
   *
   * The session reviews `revision`, `bookmark` or `pr`. Without any of them, it reviews the working
   * copy, not an inferred parent bookmark.
   */
  start: procedure
    .input(
      type({
        path: Text,
        "revision?": Text,
        "bookmark?": Text,
        "pr?": PullRequestRef,
        "agentSession?": Text,
      }),
    )
    .mutation(async (options): Promise<AgentSession> => {
      const services = options.ctx.services;
      const { path, agentSession, ...target } = options.input;
      if (Object.values(target).filter((value) => value !== undefined).length > 1)
        throw new Error("Choose one of a revision, a bookmark or a PR.");
      const workingCopy = await services.workingCopies.add(path);
      return startSession(services, workingCopy.id, target, agentSession ?? "");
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

/** Start (or resume) a session on one target in a registered working copy; see `start`. */
export async function startSession(
  services: Services,
  workingCopy: string,
  target: { revision?: string; bookmark?: string; pr?: PullRequestRefValue },
  agentSession: string,
): Promise<AgentSession> {
  const { workingCopies, agentSessions, storage, github } = services;
  const { revision, pr } = target;
  let bookmark = target.bookmark;
  if (pr) {
    const current = await github.pullRequest(pr.repo, pr.number);
    if (current.state === "closed") throw new Error("The PR is closed.");
    // Create the PR's review now, so the agent can attach before the reader first opens the PR.
    const head = current.head.sha;
    await recordPullRequest(storage, reviewAlias(pr), [head], false, head);
    // Show the agent's own copy of the PR's bookmark, which can have commits it hasn't pushed yet.
    bookmark = current.head.ref;
  }

  // An omitted target uses the browser's unbookmarked scope so its comments reach this agent.
  const snapshot = await prepareLocalReview(
    storage,
    revision === undefined || revision === "@"
      ? await workingCopies.bookmarkSnapshot(workingCopy, bookmark ?? "")
      : await workingCopies.revisionSnapshot(workingCopy, revision),
    github,
    workingCopies,
  );

  // Look up the PR's review only after preparing the snapshot. Preparing can merge that review into
  // a local review and delete it, so an earlier ID could name a deleted review.
  const review = pr && (await findOrCreateReview(storage, reviewAlias(pr)));
  // Someone can reopen a PR, but Biff never reopens its review, and a refresh would leave it.
  if (review?.closed) throw new Error("Biff ended this PR's review when the PR closed.");
  return agentSessions.start(snapshot, agentSession, review?.id);
}
