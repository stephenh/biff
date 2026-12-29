import type { Conversation } from "../../shared/discussions/githubComments";
import type { PendingComment } from "../../shared/discussions/pendingReview";
import {
  commentReadKey,
  conversationActivity,
  isCommentResolved,
  relevantComments,
} from "../../shared/discussions/commentActivity";
import { comparisonKey, type LineThread } from "./lineComments";
import type { useConversation } from "./useConversation";
import type { PullRequestRef } from "../../server/trpc/refs";
import { trpc } from "../resources/trpc";

/** Group replies under their roots and give local review comments their own previews. */
export function buildThreads(
  conversation: Conversation | undefined,
  pendingComments: PendingComment[],
): LineThread[] {
  const inline = conversation?.inline ?? [];
  const threads: LineThread[] = inline
    .filter((entry) => !entry.in_reply_to_id && entry.path)
    .map((entry) => ({
      id: `comment-${entry.id}`,
      marker: { type: "github", label: `@${entry.user.login}` },
      location: entry.biffAttachment?.matched
        ? entry.biffAttachment
        : {
            path: entry.path!,
            line: entry.line ?? entry.original_line ?? 1,
            side: entry.side ?? "RIGHT",
          },
      comparison: entry.biffAttachment && comparisonKey(entry.biffAttachment),
      outdated: entry.biffAttachment ? !entry.biffAttachment.matched : entry.line == null,
      needsReanchoring: Boolean(entry.biffAttachment && !entry.biffAttachment.matched),
      resolved: entry.reviewThread?.resolved,
      canResolve: entry.reviewThread?.canResolve,
      canReopen: entry.reviewThread?.canReopen,
      comments: [entry, ...inline.filter((reply) => reply.in_reply_to_id === entry.id)],
    }));
  return [
    ...threads,
    ...pendingComments.map((comment, index): LineThread => ({
      // Publishing another draft can change this comment's index while its editor is open.
      id: pendingThreadId(comment.id ?? index),
      marker: { type: "draft", label: "Draft" },
      location: { path: comment.path, line: comment.line, side: comment.side },
      comparison: comparisonKey(comment),
      pendingComment: comment,
      outdated: comment.needsReanchoring,
      needsReanchoring: comment.needsReanchoring,
      comments: [
        {
          id: -index - 1,
          body: comment.body,
          user: { login: "You" },
          avatarLogin: conversation?.viewer,
          html_url: "",
        },
      ],
    })),
  ];
}

/** The preview and its unsent edits share a key. Older comments used their array index. */
export function pendingThreadId(id: string | number): string {
  return `pending-${id}`;
}

/**
 * Every thread of a PR's conversation: its inline threads, then each general comment, then each
 * review summary.
 *
 * A message counts toward unread only when the inbox would count it; see `relevantComments`.
 */
export function buildDiscussionThreads(
  conversation: Conversation | undefined,
  inline: LineThread[],
  author: string,
): LineThread[] {
  if (!conversation) return inline;
  const relevant = conversation.viewer
    ? new Set(
        relevantComments(conversationActivity(conversation), conversation.viewer, author).map(
          commentReadKey,
        ),
      )
    : undefined;
  // GitHub issue comments are independent top-level messages, not replies to the first comment.
  const general: LineThread[] = conversation.comments.map((comment) => ({
    ...generalDiscussionThread(),
    id: `general:${comment.id}`,
    comments: [comment],
    readKeys: [`general:${comment.id}`],
    resolved: isCommentResolved(comment),
    canResolve: true,
    canReopen: true,
  }));
  const reviews: LineThread[] = conversation.reviews
    .filter((review) => review.state !== "PENDING" && review.body?.trim())
    .map((review) => ({
      id: `review:${review.id}`,
      marker: { type: "github", label: "GitHub" },
      kind: "review",
      location: { path: "Review summaries", line: 1, side: "RIGHT" },
      comments: [review],
      readKeys: [`review:${review.id}`],
    }));
  return [...inline, ...general, ...reviews].map((thread) => ({
    ...thread,
    comments: thread.comments.map((comment) => ({
      ...comment,
      readKey: `${thread.kind ?? "github"}:${comment.id}`,
      own: Boolean(
        conversation.viewer &&
        conversation.viewer.toLowerCase() === comment.user.login.toLowerCase(),
      ),
    })),
    readKeys: (thread.readKeys ?? thread.comments.map((comment) => `github:${comment.id}`)).filter(
      (key) => !relevant || relevant.has(key),
    ),
  }));
}

/** Supply the shared location and a stable composer for a new top-level PR comment. */
export function generalDiscussionThread(): LineThread {
  return {
    id: "general",
    marker: { type: "github", label: "GitHub" },
    kind: "general",
    location: { path: "PR discussion", line: 1, side: "RIGHT" },
    comments: [],
    readKeys: [],
  };
}

/**
 * Resolve or reopen a GitHub thread, or a PR comment in Biff, without making the reader wait.
 *
 * The thread changes now and the server's answer replaces it. Completing a thread resolves it only
 * when the reader started it and may resolve it; the server applies that rule, and the preview
 * repeats it. Resolving a GitHub thread also reads its messages, so its unread count clears now too.
 */
export function resolveConversationThread(
  pr: PullRequestRef,
  conversation: ReturnType<typeof useConversation>,
  thread: LineThread,
  resolved: boolean,
  complete = false,
): void {
  const root = thread.comments[0];
  if (!root || thread.resolved === undefined) return;

  // A PR comment's resolution is Biff's own state; GitHub has no resolution for it.
  if (thread.kind === "general") {
    conversation.mutate(
      `PR comment by ${root.user.login}`,
      (current) =>
        current && {
          ...current,
          comments: current.comments.map((entry) =>
            entry.id === root.id ? { ...entry, biffResolved: resolved } : entry,
          ),
        },
      async () => {
        const result = await trpc.pr.resolveComment.mutate({ pr, id: root.id, resolved });
        conversation.setData(
          (current) =>
            current && {
              ...current,
              comments: current.comments.map((entry) =>
                entry.id === root.id ? { ...entry, biffResolved: result.resolved } : entry,
              ),
            },
        );
      },
    );
    return;
  }

  const target = root.reviewThread;
  if (!target) return;
  const keys = thread.comments.map((comment) => comment.readKey ?? `github:${comment.id}`);
  const preview = complete ? target.resolved || Boolean(root.own && target.canResolve) : resolved;
  // Allow reversing the change before the server sends fresh permissions.
  const previewThread = {
    ...target,
    resolved: preview,
    canResolve: target.canResolve || (!preview && target.canReopen),
    canReopen: target.canReopen || (preview && target.canResolve),
  };
  conversation.mutate(
    `Thread ${thread.location.path}:${thread.location.line}`,
    (current) =>
      current && {
        ...current,
        commentReads:
          preview || complete
            ? [...new Set([...(current.commentReads ?? []), ...keys])]
            : current.commentReads,
        inline: current.inline.map((comment) =>
          comment.reviewThread?.id === target.id
            ? { ...comment, reviewThread: previewThread }
            : comment,
        ),
      },
    async () => {
      const result = await trpc.pr.resolveThread.mutate({
        pr,
        id: target.id,
        resolved,
        keys,
        ...(complete ? { complete: true } : {}),
      });
      conversation.setData((current) => {
        if (!current) return result;
        // Different threads save independently; one response must not undo another thread's change.
        const changed = new Map(
          result.inline
            .filter((comment) => comment.reviewThread?.id === target.id)
            .map((comment) => [comment.id, comment]),
        );
        return {
          ...current,
          commentReads: [
            ...new Set([...(current.commentReads ?? []), ...(result.commentReads ?? [])]),
          ],
          inline: current.inline.map((comment) => changed.get(comment.id) ?? comment),
        };
      });
    },
  );
}
