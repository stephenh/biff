import { type } from "arktype";
import { changeDiscussionMessage } from "../changeDiscussionMessage";
import { fileHash } from "../discussionActions";
import { updateDiscussion } from "../discussionThreads";
import { prepareLocalReview } from "../prepareLocalReview";
import { appendMessage } from "../agentSessions";
import { commentReads } from "../reviewStore";
import { resolveDiscussionThread } from "../resolveDiscussionThread";
import { CommentText, ReadKeys } from "./schemas";
import { procedure, router } from "./init";
import { ensureAliasReviewId, findAliasReviewId } from "./refs";
import type { ApiContext } from "./init";
import type { ReviewSession, ReviewThread } from "../../shared/localReview";

/** One agent review session, by the UUID `biff review start` printed. */
const SessionRef = type({ id: /^[a-f0-9-]{36}$/ });

/** A filesystem path, revision, bookmark, or host session name sent by the CLI. */
const Text = type("string.nonblank").and("string <= 65000");

/** A delivery cursor; acknowledgments and waits count messages from zero. */
const Sequence = "number.integer >= 0";

/** A thread or message in the session. */
const ThreadRef = SessionRef.and({ threadId: "0 < string <= 200" });

/** Who wrote a reply or resolution. The browser writes as the user, and `biff review` writes as the agent. */
const Author = "'user' | 'agent'";

/**
 * Agent review sessions: a coding agent's live review of its own working copy.
 *
 * `biff review` (the CLI that agents run), the OpenCode plugin, and the browser's collaboration view
 * all call these. Each change bumps the session's `sequence`, which agents wait on and acknowledge.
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
   * Long-poll for user feedback after `after` (default: the acknowledged sequence).
   *
   * Answers within about 25 seconds even with no news, so callers simply ask again.
   */
  wait: procedure
    .input(SessionRef.and({ "after?": Sequence }))
    .query((options): Promise<ReviewSession> => {
      return options.ctx.services.agentSessions.wait(
        options.input.id,
        options.input.after,
        options.signal ?? new AbortController().signal,
      );
    }),

  /** The session now and after every change, agent or user, until it finishes. A reconnect starts with current state. */
  updates: procedure
    .input(SessionRef)
    .subscription(async function* (options): AsyncGenerator<ReviewSession> {
      const sessions = options.ctx.services.agentSessions;
      const signal = options.signal ?? new AbortController().signal;
      let after = -1;
      while (!signal.aborted) {
        const review = await sessions.wait(options.input.id, after, signal, true);
        yield review;
        after = review.sequence;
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

  /** Record that the agent has received feedback up to `sequence`. */
  acknowledge: procedure
    .input(SessionRef.and({ sequence: Sequence }))
    .mutation((options): Promise<ReviewSession> => {
      return options.ctx.services.agentSessions.update(options.input.id, false, (review) => {
        if (options.input.sequence > review.sequence - 1)
          throw new Error("Cannot acknowledge unseen feedback");
        review.acknowledged = Math.max(review.acknowledged, options.input.sequence);
      });
    }),

  /** Close the session; it stays readable but accepts no new comments. */
  finish: procedure.input(SessionRef).mutation((options): Promise<ReviewSession> =>
    options.ctx.services.agentSessions.update(options.input.id, true, (review) => {
      review.finished = true;
    }),
  ),

  /**
   * Start a thread on lines of the comparison the user saw.
   *
   * The comparison must still be the session's current one; otherwise the line numbers may point elsewhere.
   */
  createThread: procedure
    .input(
      SessionRef.and({
        path: Text,
        line: "number.integer > 0",
        "endLine?": "number.integer > 0",
        side: "'LEFT' | 'RIGHT'",
        commitId: Text,
        "baseCommitId?": Text,
        body: CommentText,
      }),
    )
    .mutation(async (options): Promise<ReviewSession> => {
      const input = options.input;
      const sessions = options.ctx.services.agentSessions;
      const current = await sessions.get(input.id);
      const baseCommitId =
        current.snapshot.changes === "all" ? current.snapshot.base?.commit_id : undefined;
      if (
        input.baseCommitId !== baseCommitId ||
        input.commitId !== current.snapshot.selected.commit_id
      )
        throw new Error("The diff changed. Refresh before posting this comment.");
      const endLine = input.endLine ?? input.line;
      if (endLine < input.line || endLine - input.line > 500) throw new Error("Invalid line range");

      // Keep a few lines around the comment so the agent can read it without the file.
      const contents = await options.ctx.services.workspaces.contents(
        current.snapshot.workspace.id,
        input.commitId,
        input.path,
        baseCommitId,
      );
      const lines = (input.side === "LEFT" ? contents.oldFile : contents.newFile).contents.split(
        "\n",
      );
      if (endLine > lines.length) throw new Error("Line outside reviewed file");
      const excerpt = lines.slice(Math.max(0, input.line - 3), endLine + 2).join("\n");

      return sessions.update(input.id, true, (review) => {
        requireOpen(review);
        if (review.snapshot.selected.commit_id !== input.commitId)
          throw new Error("The diff changed. Refresh before posting this comment.");
        if (
          (review.snapshot.changes === "all" ? review.snapshot.base?.commit_id : undefined) !==
          baseCommitId
        )
          throw new Error("The diff changed. Refresh before posting this comment.");
        const anchor = {
          path: input.path,
          line: input.line,
          endLine,
          side: input.side,
          commitId: input.commitId,
          baseCommitId,
          excerpt,
          fileHash: fileHash(contents),
          oldPath: contents.oldFile.name,
        };
        const thread: ReviewThread = {
          id: crypto.randomUUID(),
          anchor,
          resolved: false,
          humanSequence: review.sequence,
          messages: [],
        };
        appendMessage(review, thread, "user", input.body);
        review.threads.push(thread);
      });
    }),

  /** Reply to a thread, which reopens it. `author` defaults to the user. */
  reply: procedure
    .input(ThreadRef.and({ body: CommentText, "author?": Author }))
    .mutation((options): Promise<ReviewSession> => {
      const input = options.input;
      const author = input.author ?? "user";
      return options.ctx.services.agentSessions.update(input.id, author === "user", (review) => {
        const thread = openThread(review, input.threadId);
        if (author === "user") thread.humanSequence = review.sequence;
        appendMessage(review, thread, author, input.body);
        thread.resolved = false;
      });
    }),

  /** Resolve or reopen a thread. When the user resolves, `keys` are the displayed messages, which become read. */
  resolve: procedure
    .input(ThreadRef.and({ resolved: "boolean", "author?": Author, "keys?": ReadKeys }))
    .mutation((options): Promise<ReviewSession> => {
      const input = options.input;
      const author = input.author ?? "user";
      return options.ctx.services.agentSessions.update(
        input.id,
        author === "user",
        async (review) => {
          const thread = openThread(review, input.threadId);
          if (author === "user") thread.humanSequence = review.sequence;
          await resolveDiscussionThread(
            review,
            thread,
            { resolved: input.resolved, author, keys: input.keys },
            options.ctx.services.github,
          );
        },
      );
    }),

  /** Edit or delete one of the user's messages; a published message changes on GitHub too. */
  changeMessage: procedure
    .input(
      ThreadRef.and({
        messageId: "0 < string <= 200",
        action: "'edit' | 'delete'",
        "body?": CommentText,
      }),
    )
    .mutation(async (options): Promise<ReviewSession> => {
      const input = options.input;
      if (input.action === "edit" && input.body === undefined)
        throw new Error("Invalid comment text");
      const value = input.action === "edit" ? input.body : undefined;
      const services = options.ctx.services;
      const sessions = options.ctx.services.agentSessions;
      const current = await sessions.get(input.id);
      requireOpen(current);

      // A session on a bookmark shares that bookmark's discussion, so the change goes there.
      if (current.discussionScope) {
        await updateDiscussion(services.storage, current.discussionScope, async (discussion) => {
          await changeDiscussionMessage(
            discussion.threads,
            input.threadId,
            input.messageId,
            value,
            services.github,
          );
        });
        return sessions.get(input.id);
      }
      return sessions.update(input.id, true, async (review) => {
        requireOpen(review);
        const thread = await changeDiscussionMessage(
          review.threads,
          input.threadId,
          input.messageId,
          value,
          services.github,
        );
        thread.humanSequence = review.sequence;
      });
    }),

  /** Messages the user has read in this session. */
  commentReads: procedure.input(SessionRef).query(async (options): Promise<string[]> => {
    const reviewId = await findAliasReviewId(
      options.ctx,
      await readAlias(options.ctx, options.input.id),
    );
    return reviewId ? commentReads(options.ctx.services.storage, reviewId) : [];
  }),

  /** Mark displayed messages read; replies that arrive later stay unread. */
  saveCommentReads: procedure
    .input(SessionRef.and({ keys: ReadKeys }))
    .mutation(async (options): Promise<string[]> => {
      const reviewId = await ensureAliasReviewId(
        options.ctx,
        await readAlias(options.ctx, options.input.id),
      );
      return commentReads(options.ctx.services.storage, reviewId, options.input.keys);
    }),
});

/** The alias a session's read receipts live under. Sessions on a bookmark share its receipts; other sessions keep their own. */
async function readAlias(ctx: ApiContext, id: string): Promise<string> {
  const review = await ctx.services.agentSessions.get(id);
  return review.discussionScope ?? `collaboration/${id}`;
}

/** Keep completed reviews readable without accepting new work. */
function requireOpen(review: ReviewSession) {
  if (review.finished) throw new Error("Review is finished. Start a new review.");
}

/** A thread in an unfinished session. */
function openThread(review: ReviewSession, threadId: string): ReviewThread {
  requireOpen(review);
  const thread = review.threads.find((entry) => entry.id === threadId);
  if (!thread) throw new Error("Thread not found");
  return thread;
}
