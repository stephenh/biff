import { useMemo, useState } from "react";
import type { LineThread } from "./lineComments";
import { activityKeys } from "../resources/activityKeys";
import { backgroundWrite } from "../resources/backgroundWrite";
import { notifyResource } from "../resources/resourceEvents";
import type { ReviewRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { trpc } from "../resources/trpc";

/**
 * Show which messages the reader has read, and mark more read without waiting for the save.
 *
 * `receipts` come from the parent's resource, such as the PR conversation or local discussion,
 * which already loads them. Keys marked read here show as read at once; the parent's next poll or
 * stream delivers them as saved. A failed save forgets them again, so they show as unread.
 */
export function useReviewCommentReads(
  review: ReviewRef | undefined,
  threads: LineThread[],
  receipts: string[] | undefined,
) {
  const [marked, setMarked] = useState<ReadonlySet<string>>(() => new Set());
  const known = useMemo(() => new Set([...(receipts ?? []), ...marked]), [receipts, marked]);
  const activityKey = review && activityKeys.commentReads(reviewAlias(review));

  /** Snapshot exact displayed IDs: a reply arriving during this save remains unread. */
  function markRead(thread: LineThread, selected = messageKeys(thread)) {
    if (!review || !activityKey) return;
    const keys = selected.filter((key) => messageKeys(thread).includes(key));
    // Some messages need no receipt, such as the reader's own. Skip the save, which would send an
    // empty list and add an entry to Activity.
    if (!keys.length) return;
    backgroundWrite({
      activityKey,
      label: `Read ${thread.location.path}:${thread.location.line}`,
      // Retry runs this again, so it shows the keys as read again too.
      send: async () => {
        setMarked((current) => new Set([...current, ...keys]));
        await trpc.review.saveCommentReads.mutate({ review, keys });
        // The inbox shows unread counts from the same receipts.
        notifyResource("biff-comment-reads");
      },
      failed: () =>
        setMarked((current) => new Set([...current].filter((key) => !keys.includes(key)))),
    });
  }

  const annotated = useMemo(
    () =>
      threads.map((thread) => {
        const unreadKeys = messageKeys(thread).filter((key) => !known.has(key));
        return { ...thread, unreadCount: unreadKeys.length, unreadKeys };
      }),
    [threads, known],
  );
  return { threads: annotated, markRead, activityKey };
}

/** Local UUIDs survive edits, publication, and switching between collaboration and ordinary reviews. */
function messageKeys(thread: LineThread): string[] {
  if (thread.pendingComment) return [];
  return thread.readKeys ?? thread.comments.map((comment) => `github:${comment.id}`);
}
