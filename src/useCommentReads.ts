import { useMemo } from "react";
import { useResource, resourceLabel } from "./api";
import type { LineThread } from "./lineComments";
import { notifyResource, useResourceEvents } from "./resourceEvents";
import type { ReviewRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";

/** Whose receipts to read: a PR or local review, or an agent review session, which keeps its own. */
export type CommentReadsOwner = ReviewRef | { session: string };

/**
 * Explicit message receipts share one durable source across dashboard and thread views.
 *
 * Queue snapshots per thread, retaining optimistic intent across modal dismissal and navigation.
 */
export function useCommentReads(
  owner: CommentReadsOwner | undefined,
  threads: LineThread[],
  receipts?: string[],
) {
  const receiptsApi = owner && commentReadsApi(owner);
  const resource = useResource<string[]>(
    !receiptsApi
      ? null
      : {
          key: `${receiptsApi.key}/comment-reads`,
          label: receiptsApi.label,
          load: receiptsApi.load,
        },
  );
  // A parent's snapshot can carry receipts this hook has not read yet.
  const known = useMemo(
    () => new Set([...(resource.data ?? []), ...(receipts ?? [])]),
    [resource.data, receipts],
  );

  useResourceEvents(resource.refreshQuiet, receiptsApi ? "biff-comment-reads" : undefined, 15000);

  /** Snapshot exact displayed IDs: a reply arriving during this save remains unread. */
  function markRead(thread: LineThread, selected = messageKeys(thread)) {
    if (!receiptsApi) return;
    const keys = selected.filter((key) => messageKeys(thread).includes(key));
    resource.mutate(
      `Read ${thread.location.path}:${thread.location.line}`,
      (current) => [...new Set([...(current ?? []), ...keys])],
      async () => {
        const saved = await receiptsApi.save(keys);
        notifyResource("biff-comment-reads");
        return saved;
      },
    );
  }

  const annotated = useMemo(
    () =>
      threads.map((thread) => {
        const unreadKeys = messageKeys(thread).filter((key) => !known.has(key));
        return { ...thread, unreadCount: unreadKeys.length, unreadKeys };
      }),
    [threads, known],
  );
  return {
    threads: annotated,
    markRead,
    scope: resource.activity,
    activity: resource.activity,
    error: resource.error,
  };
}

/** Agent review sessions keep receipts per session; PRs and local reviews keep them per review. */
function commentReadsApi(owner: CommentReadsOwner) {
  if ("session" in owner) {
    const id = owner.session;
    return {
      key: `agent-session/${id}`,
      label: "Load comment read state",
      load: (signal: AbortSignal) => trpc.agentReview.commentReads.query({ id }, { signal }),
      save: (keys: string[]) => trpc.agentReview.saveCommentReads.mutate({ id, keys }),
    };
  }
  return {
    key: reviewAlias(owner),
    label: resourceLabel("Load comment read state", owner),
    load: (signal: AbortSignal) => trpc.review.commentReads.query({ review: owner }, { signal }),
    save: (keys: string[]) => trpc.review.saveCommentReads.mutate({ review: owner, keys }),
  };
}

/** Local UUIDs survive edits, publication, and switching between collaboration and ordinary reviews. */
function messageKeys(thread: LineThread): string[] {
  if (thread.draftIndex !== undefined) return [];
  return thread.readKeys ?? thread.comments.map((comment) => `github:${comment.id}`);
}
