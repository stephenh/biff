import { useEffect, useMemo, useState } from "react";
import { useResource, resourceLabel } from "./api";
import type { LineThread } from "./lineComments";
import { useOptimisticSave } from "./useOptimisticSave";
import { notifyResource, useResourceEvents } from "./resourceEvents";
import { agentReviewId, reviewRef } from "./reviewRefs";
import { trpc } from "./trpc";

/**
 * Explicit message receipts share one durable source across dashboard and thread views.
 *
 * Queue snapshots per thread, retaining optimistic intent across modal dismissal and navigation.
 */
export function useCommentReads(
  endpoint: string | undefined,
  threads: LineThread[],
  receipts?: string[],
) {
  const receiptsApi = endpoint ? commentReadsApi(endpoint) : undefined;
  const resource = useResource<string[]>(
    !receiptsApi
      ? null
      : { key: `${endpoint}/comment-reads`, label: receiptsApi.label, load: receiptsApi.load },
  );
  const [saved, setSaved] = useState<{ endpoint: string; keys: string[] }>();
  const scope = `comment-reads:${endpoint}`;
  const known = useMemo(
    () =>
      new Set([
        ...(resource.data ?? []),
        ...(receipts ?? []),
        ...(saved && saved.endpoint === endpoint ? saved.keys : []),
      ]),
    [resource.data, receipts, saved, endpoint],
  );
  const values = useMemo(
    () =>
      new Map(
        threads.map((thread) => [
          thread.id,
          JSON.stringify(messageKeys(thread).filter((key) => known.has(key))),
        ]),
      ),
    [threads, known],
  );
  const queue = useOptimisticSave(scope, values);

  useEffect(() => {
    if (endpoint && resource.data)
      setSaved((previous) => ({
        endpoint,
        keys: [
          ...new Set([
            ...(previous?.endpoint === endpoint ? previous.keys : []),
            ...resource.data!,
          ]),
        ],
      }));
  }, [endpoint, resource.data]);

  useResourceEvents(resource.refreshQuiet, endpoint ? "biff-comment-reads" : undefined, 15000);

  /** Snapshot exact displayed IDs: a reply arriving during this save remains unread. */
  function markRead(thread: LineThread, selected = messageKeys(thread)) {
    if (!receiptsApi) return;
    const keys = JSON.stringify([
      ...new Set([
        ...JSON.parse(queue.intent(thread.id, values.get(thread.id) ?? "[]")),
        ...selected.filter((key) => messageKeys(thread).includes(key)),
      ]),
    ]);
    queue.save(
      thread.id,
      keys,
      values.get(thread.id) ?? "[]",
      async (snapshot) => {
        await receiptsApi.save(JSON.parse(snapshot));
        notifyResource("biff-comment-reads");
      },
      `Read ${thread.location.path}:${thread.location.line}`,
    );
  }

  const annotated = useMemo(
    () =>
      threads.map((thread) => {
        const read = new Set<string>([...known, ...JSON.parse(queue.value(thread.id, "[]"))]);
        const unreadKeys = messageKeys(thread).filter((key) => !read.has(key));
        return { ...thread, unreadCount: unreadKeys.length, unreadKeys };
      }),
    [threads, known, queue, queue.version],
  );
  return {
    threads: annotated,
    markRead,
    scope,
    activity: resource.activity,
    error: resource.error,
  };
}

/** Agent review sessions keep receipts per session; PRs and local reviews keep them per review. Other endpoints have none. */
function commentReadsApi(endpoint: string) {
  const session = agentReviewId(endpoint);
  if (session) {
    return {
      label: "Load comment read state",
      load: (signal: AbortSignal) =>
        trpc.agentReview.commentReads.query({ id: session }, { signal }),
      save: (keys: string[]) => trpc.agentReview.saveCommentReads.mutate({ id: session, keys }),
    };
  }
  const ref = reviewRef(endpoint);
  if (!ref) return undefined;
  return {
    label: resourceLabel("Load comment read state", ref),
    load: (signal: AbortSignal) => trpc.review.commentReads.query({ review: ref }, { signal }),
    save: (keys: string[]) => trpc.review.saveCommentReads.mutate({ review: ref, keys }),
  };
}

/** Local UUIDs survive edits, publication, and switching between collaboration and ordinary reviews. */
function messageKeys(thread: LineThread): string[] {
  if (thread.draftIndex !== undefined) return [];
  return thread.readKeys ?? thread.comments.map((comment) => `github:${comment.id}`);
}
