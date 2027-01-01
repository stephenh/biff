import { autoReadCommentAuthors } from "../preferences";
import type { PullEvent } from "../prs/inbox/inbox";
import type { Conversation, GitHubComment } from "./githubComments";

/** Use the same message identities in dashboard snapshots and every discussion view. */
export function commentReadKey(event: PullEvent): string {
  return event.key.replace(/^inline:/, "github:");
}

/** General comments form one conversation; review summaries have no reply API. */
export function conversationActivity(conversation: Conversation): PullEvent[] {
  return [
    ...conversation.comments.map((comment) => ({
      key: `general:${comment.id}`,
      thread: "general",
      actor: comment.user.login,
      at: comment.created_at || "",
      kind: "reply" as const,
    })),
    ...conversation.inline.map((comment) => ({
      key: `inline:${comment.id}`,
      thread: `inline:${comment.in_reply_to_id ?? comment.id}`,
      actor: comment.user.login,
      at: comment.created_at || "",
      kind: "reply" as const,
    })),
    ...conversation.reviews
      .filter((review) => review.state !== "PENDING")
      .map((review) => ({
        key: `review:${review.id}`,
        actor: review.user.login,
        at: review.submitted_at || "",
        kind: "review" as const,
        hasBody: Boolean(review.body?.trim()),
      })),
  ];
}

/** Authors read all feedback; reviewers read replies to conversations they joined. */
export function relevantComments(events: PullEvent[], viewer: string, author: string): PullEvent[] {
  const login = viewer.toLowerCase();
  const participated = new Set(
    events
      .filter((event) => event.actor.toLowerCase() === login && event.thread)
      .map((event) => event.thread),
  );
  return events.filter(
    (event) =>
      event.actor.toLowerCase() !== login &&
      (event.kind !== "review" || event.hasBody) &&
      (login === author.toLowerCase() ||
        (event.kind === "reply" &&
          event.thread &&
          event.key !== event.thread &&
          participated.has(event.thread))),
  );
}

/** Automated bookkeeping and audit comments stay visible without requiring reader acknowledgement. */
export function isAutoReadAuthor(login: string): boolean {
  return autoReadCommentAuthors.some((author) => author.toLowerCase() === login.toLowerCase());
}

/**
 * Whether a PR-level comment shows as resolved: the reader's choice, or else whether a bot wrote
 * it.
 */
export function isCommentResolved(comment: GitHubComment): boolean {
  return (
    comment.biffResolved ??
    (comment.user.type === "Bot" ||
      comment.user.login.toLowerCase().endsWith("[bot]") ||
      isAutoReadAuthor(comment.user.login))
  );
}
