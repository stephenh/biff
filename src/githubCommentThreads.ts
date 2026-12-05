import type { Conversation, DraftComment } from "../shared/types";
import {
  commentReadKey,
  conversationActivity,
  isCommentResolved,
  relevantComments,
} from "../shared/commentActivity";
import type { LineThread } from "./lineComments";
import type { useConversation } from "./useConversation";
import { publicationPending, publicationThreadId } from "./commentPublications";
import type { PullRequestRef } from "../server/trpc/refs";
import { trpc } from "./trpc";

/** Group replies under their roots and give local review comments their own previews. */
export function buildThreads(
  conversation: Conversation | undefined,
  drafts: DraftComment[],
): LineThread[] {
  const inline = conversation?.inline ?? [];
  const threads: LineThread[] = inline
    .filter((entry) => !entry.in_reply_to_id && entry.path)
    .map((entry) => ({
      id: publicationThreadId(entry, "inline"),
      location: entry.biffAttachment?.matched
        ? entry.biffAttachment
        : {
            path: entry.path!,
            line: entry.line ?? entry.original_line ?? 1,
            side: entry.side ?? "RIGHT",
          },
      outdated: entry.biffAttachment ? !entry.biffAttachment.matched : entry.line == null,
      needsReanchoring: Boolean(entry.biffAttachment && !entry.biffAttachment.matched),
      resolved: entry.reviewThread?.resolved,
      canResolve: entry.reviewThread?.canResolve,
      canReopen: entry.reviewThread?.canReopen,
      comments: [entry, ...inline.filter((reply) => reply.in_reply_to_id === entry.id)],
    }));
  // The durable draft remains recovery text, but is not a second copy of its submitted message.
  const submitted = new Map(
    inline
      .filter((comment) => comment.publication?.draftId)
      .map((comment) => [comment.publication!.draftId, comment.body]),
  );
  return [
    ...threads,
    ...drafts.flatMap((draft, index) =>
      draft.id && submitted.get(draft.id) === draft.body
        ? []
        : [
            {
              id: `draft-${index}`,
              location: draft,
              draftIndex: index,
              outdated: draft.needsReanchoring,
              needsReanchoring: draft.needsReanchoring,
              comments: [
                { id: -index - 1, body: draft.body, user: { login: "You (draft)" }, html_url: "" },
              ],
            },
          ],
    ),
  ];
}

/** Keep unread eligibility identical to the dashboard, including non-inline feedback. */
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
    id: publicationThreadId(comment, "general"),
    comments: [comment],
    readKeys: publicationPending(comment) ? [] : [`general:${comment.id}`],
    resolved: isCommentResolved(comment),
    canResolve: !publicationPending(comment),
    canReopen: !publicationPending(comment),
  }));
  const reviews: LineThread[] = conversation.reviews
    .filter((review) => review.state !== "PENDING" && review.body?.trim())
    .map((review) => ({
      id: `review:${review.id}`,
      kind: "review",
      location: { path: "Review summaries", line: 1, side: "RIGHT" },
      comments: [review],
      readKeys: [`review:${review.id}`],
    }));
  return [...inline, ...general, ...reviews].map((thread) => {
    // These are the viewer's own submissions, even before GitHub returns the author's login.
    const submittedKeys = new Set(
      thread.comments
        .filter((comment) => comment.publication)
        .map((comment) => `${thread.kind ?? "github"}:${comment.id}`),
    );
    return {
      ...thread,
      comments: thread.comments.map((comment) => ({
        ...comment,
        readKey: `${thread.kind ?? "github"}:${comment.id}`,
        own:
          !publicationPending(comment) &&
          Boolean(
            comment.publication ||
            (conversation.viewer &&
              conversation.viewer.toLowerCase() === comment.user.login.toLowerCase()),
          ),
      })),
      readKeys: (
        thread.readKeys ?? thread.comments.map((comment) => `github:${comment.id}`)
      ).filter((key) => (!relevant || relevant.has(key)) && !submittedKeys.has(key)),
    };
  });
}

/** Supply the shared location and a stable composer for a new top-level PR comment. */
export function generalDiscussionThread(): LineThread {
  return {
    id: "general",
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
  if (!root || thread.resolved === undefined || publicationPending(root)) return;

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
              version: result.version ?? current.version,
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
  const keys = thread.comments
    .filter((comment) => !publicationPending(comment))
    .map((comment) => comment.readKey ?? `github:${comment.id}`);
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
          version: Math.max(current.version ?? 0, result.version ?? 0),
          commentReads: [
            ...new Set([...(current.commentReads ?? []), ...(result.commentReads ?? [])]),
          ],
          inline: current.inline.map((comment) => changed.get(comment.id) ?? comment),
        };
      });
    },
  );
}
