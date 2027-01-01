import type { Database } from "bun:sqlite";
import type { PullEvent } from "../../shared/inbox/inbox";
import type {
  CommentAttachment,
  Conversation,
  GitHubComment,
} from "../../shared/discussions/githubComments";
import type { Storage } from "../database/storage";
import { queryReviewByAlias } from "../stores/reviewStore";
import { commentReadsByAlias } from "../discussions/commentReads";
import { queryCommentReads } from "../stores/reviewCommentReadStore";
import type { ReviewId } from "../../shared/reviews/reviews";
import {
  queryAgentMessages,
  queryGitHubMessageEvents,
  queryGitHubMessages,
} from "../stores/reviewMessageStore";
import { queryAttachmentsByThread } from "../stores/threadAttachmentStore";
import { queryReviewComments, queryReviewEvents } from "../stores/prReviewStore";
import { commentReadKey, relevantComments } from "../../shared/discussions/commentActivity";

/**
 * The PR's saved conversation, rebuilt from its messages rather than from a stored copy.
 *
 * GitHub-only fields, such as a comment's line, come from each message's saved JSON. Each thread
 * supplies its current attachment and resolution, so a change Biff saved shows on the next read.
 */
export function readConversation(
  storage: Storage,
  pr: string,
  viewer: string,
  permissions = true,
): Conversation {
  const db = storage.db;
  const comments: GitHubComment[] = [];
  const inline: GitHubComment[] = [];
  const identity = queryReviewByAlias(db, pr);
  const attachments = identity ? queryAttachmentsByThread(db, identity.id) : new Map();
  for (const row of queryGitHubMessages(db, pr)) {
    const context = JSON.parse(row.github_context ?? "{}") as Partial<GitHubComment>;
    const remoteThread =
      permissions && row.github_thread
        ? (JSON.parse(row.github_thread) as GitHubComment["reviewThread"])
        : undefined;
    const saved = attachments.get(row.thread_id);
    const attachment: CommentAttachment | undefined = saved && {
      path: saved.path,
      side: saved.side,
      line: saved.line,
      commitId: saved.commit_id,
      baseCommitId: saved.base_commit_id,
      matched: Boolean(saved.matched),
    };
    const comment: GitHubComment = {
      ...context,
      id: row.github_id,
      body: row.author === "agent" ? `**Agent:**\n\n${row.body}` : row.body,
      user: { ...context.user, login: row.login ?? "" },
      html_url: row.github_url ?? "",
      created_at: row.published_at ?? "",
      ...(row.github_kind === "inline_comment" && !context.in_reply_to_id
        ? { biffThreadId: row.thread_id }
        : {}),
      ...(remoteThread
        ? { reviewThread: { ...remoteThread, resolved: Boolean(row.resolved) } }
        : {}),
      ...(attachment && !context.in_reply_to_id ? { biffAttachment: attachment } : {}),
      ...(row.biff_resolved === null ? {} : { biffResolved: Boolean(row.biff_resolved) }),
    };
    (row.github_kind === "issue_comment" ? comments : inline).push(comment);
  }
  return {
    comments,
    inline,
    reviews: queryReviewComments(db, pr),
    viewer,
    commentReads: commentReadsByAlias(storage, pr),
  };
}

/** The PR's published replies and submitted reviews as events, for unread counts and bot reads. */
export function conversationEvents(db: Database, pr: string): PullEvent[] {
  const events: PullEvent[] = queryGitHubMessageEvents(db, pr).map((message) => ({
    key: `${message.github_kind === "issue_comment" ? "general" : "inline"}:${message.github_id}`,
    actor: message.login ?? "",
    at: message.published_at ?? "",
    kind: "reply",
    ...(message.thread_key ? { thread: message.thread_key } : {}),
  }));
  return [...events, ...queryReviewEvents(db, pr)];
}

/**
 * How many of the PR's threads have unread messages. The inbox and the PR stack both show this count, and
 * it matches the threads that the PR page marks unread.
 *
 * It counts unread GitHub messages that the reader needs to read (see `relevantComments`), and unread
 * replies from a coding agent or Claude in Biff. A PR without a `review` has no saved messages or read
 * receipts, so only its reviews on GitHub count.
 */
export function unreadThreadCount(
  db: Database,
  pr: string,
  viewer: string,
  author: string,
  review?: ReviewId,
): number {
  const reads = new Set(review ? queryCommentReads(db, review) : []);
  const unread = new Set<string>();
  // The PR page shows each general comment and each review summary as its own thread, so count those
  // by their own keys.
  for (const event of relevantComments(conversationEvents(db, pr), viewer, author))
    if (!reads.has(commentReadKey(event)))
      unread.add(event.thread && event.thread !== "general" ? event.thread : event.key);

  // An agent's message keeps its `local:` read key after publication; see `biffLineThread`. A
  // published thread has the same key here as in the GitHub loop, so the set counts it once.
  if (review)
    for (const message of queryAgentMessages(db, review))
      if (!reads.has(`local:${message.id}`)) unread.add(message.thread);
  return unread.size;
}
