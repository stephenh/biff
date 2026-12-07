import { useEffect, useMemo, useState } from "react";
import type { Discussion, ReviewMessage, ReviewThread } from "../../shared/discussions/discussion";
import type { CommentSelection, LineThread } from "./lineComments";
import { latestVersion, useResource, resourceLabel } from "../resources/resource";
import { activityKeys } from "../resources/activityKeys";
import { useCommentReads } from "./useCommentReads";
import { FollowUpButton } from "../progress/FollowUpButton";
import { subscribeDiscussion } from "../resources/resourceEvents";
import type { ReviewRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { trpc } from "../resources/trpc";
import { DiscussionDrawer } from "./DiscussionDrawer";
import {
  BiffThreadDialog,
  ThreadPublication,
  biffLineThread,
  messageAuthor,
} from "./BiffThreadDialog";
import { Markdown } from "../ui/Markdown";

interface Snapshot {
  commitId?: string;
  baseCommitId?: string;
}

export type LocalDiscussion = ReturnType<typeof useLocalDiscussion>;

/**
 * Load and change a review's Biff threads, which a local review and its PR share.
 *
 * Thread anchors stay on their recorded snapshot; the drawer keeps outdated threads accessible.
 * `LocalDiscussionButton`, `LocalDiscussionPanel`, and `BiffThreadComposer` render what this
 * hook loads. `viewer` is the reader's GitHub login, from the PR's conversation. It tells the
 * reader's published messages apart from other people's GitHub replies; a working copy's review
 * has none.
 */
export function useLocalDiscussion(
  review: ReviewRef | undefined,
  snapshot: Snapshot,
  viewer: string | undefined,
  onChanged?: () => void,
  onOpenFromList?: (selection: CommentSelection) => void,
) {
  const alias = review && reviewAlias(review);
  const resource = useResource<Discussion>(
    review
      ? {
          key: `${alias}/discussion`,
          label: resourceLabel("Load local comments", review),
          load: (signal) => trpc.review.discussion.query({ review }, { signal }),
        }
      : null,
    { reconcile: latestDiscussion },
  );
  const [active, setActive] = useState<CommentSelection>();
  const [panelOpen, setPanelOpen] = useState(false);
  const allData = resource.data;
  const data = useMemo(
    () =>
      allData
        ? {
            ...allData,
            threads: allData.threads.filter(
              (thread) => thread.kind === "biff" && !thread.discarded,
            ),
          }
        : undefined,
    [allData],
  );
  const thread = data?.threads.find((entry) => `local:${entry.id}` === active?.threadId);

  useEffect(() => {
    setActive(undefined);
  }, [alias, snapshot.commitId, snapshot.baseCommitId]);
  useEffect(() => {
    if (!review) return;
    const unsubscribe = subscribeDiscussion(review, resource.setData);
    window.addEventListener("focus", resource.refresh);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", resource.refresh);
    };
  }, [alias]);

  /** A comment remains local until a separate publish request succeeds. */
  async function mutate(change: (ref: ReviewRef) => Promise<Discussion>): Promise<void> {
    if (!review) throw new Error("Open All changes to comment on this review.");
    resource.setData(await change(review));
    onChanged?.();
  }

  /**
   * Record the exact base and head used by the visible diff.
   *
   * `submissionId` stays the same for the same composed text, so a retry after a lost response adds nothing.
   */
  async function create(
    selection: CommentSelection,
    body: string,
    submissionId: string,
  ): Promise<void> {
    const commitId = snapshot.commitId;
    if (!commitId) throw new Error("Open All changes to comment on this review.");
    await mutate((ref) =>
      trpc.review.createThread.mutate({
        review: ref,
        ...selection.line,
        commitId,
        baseCommitId: snapshot.baseCommitId,
        body,
        submissionId,
      }),
    );
  }

  /** The composer offers thread actions only once its thread exists; a thread removed meanwhile fails the action. */
  function openThread(): ReviewThread {
    if (!thread) throw new Error("Comment thread not found");
    return thread;
  }

  /** Existing Biff threads always use their own composer, even in a PR view. */
  function open(selection: CommentSelection) {
    setPanelOpen(false);
    setActive(selection);
  }

  /**
   * Resolve the recorded Biff thread without moving its anchor or discarding a reply draft.
   *
   * The thread changes now. Resolving also reads its messages, so its unread count clears too.
   */
  function resolveThread(target: LineThread, resolved: boolean) {
    const entry = data?.threads.find((thread) => `local:${thread.id}` === target.id);
    if (!review || !entry) return;
    const keys = target.comments.map((comment) => comment.readKey ?? `local:${comment.id}`);
    resource.mutate(
      `Thread ${entry.anchor.path}:${entry.anchor.line}`,
      (current) =>
        current && {
          ...current,
          commentReads: resolved
            ? [...new Set([...(current.commentReads ?? []), ...keys])]
            : current.commentReads,
          threads: current.threads.map((thread) =>
            thread.id === entry.id ? { ...thread, resolved } : thread,
          ),
        },
      async () => {
        const result = await trpc.review.resolveBiffThread.mutate({
          review,
          threadId: entry.id,
          resolved,
          keys,
        });
        onChanged?.();
        return result;
      },
    );
  }

  /** Outdated anchors remain readable without focusing an unrelated line in the current snapshot. */
  function openFromList(entry: ReviewThread) {
    const selection = {
      line: entry.attachment?.matched ? entry.attachment : entry.anchor,
      threadId: `local:${entry.id}`,
    };
    if (onOpenFromList && !isOutdated(entry, snapshot)) onOpenFromList(selection);
    else open(selection);
  }

  /** Open a flagged follow-up's thread, if it is one of these Biff threads. */
  function openFollowUp(id: string) {
    const entry = data?.threads.find((thread) => `local:${thread.id}` === id);
    if (entry) openFromList(entry);
  }

  /** Close the open thread's composer. */
  function close() {
    setActive(undefined);
  }

  /** Whether a thread's anchor belongs to a different snapshot than the visible diff. */
  function outdated(entry: ReviewThread): boolean {
    return isOutdated(entry, snapshot);
  }

  /** Reply to the open thread, or start a thread at the open selection. */
  function save(selection: CommentSelection, body: string, submissionId: string): Promise<void> {
    return thread
      ? mutate((ref) =>
          trpc.review.replyToThread.mutate({
            review: ref,
            threadId: thread.id,
            body,
            submissionId,
          }),
        )
      : create(selection, body, submissionId);
  }

  /** Resolve the open thread, or reopen it when it is already resolved. */
  function toggleResolved() {
    const target = threads.find((entry) => entry.id === `local:${openThread().id}`);
    if (target) resolveThread(target, !target.resolved);
  }

  /** Edit one of the reader's messages in the open thread. */
  function editMessage(messageId: string, body: string): Promise<void> {
    return mutate((ref) =>
      trpc.review.editOrDeleteMessage.mutate({
        review: ref,
        threadId: openThread().id,
        messageId,
        action: "edit",
        body,
      }),
    );
  }

  /** Delete one of the reader's messages; deleting the only message closes its thread. */
  async function deleteMessage(messageId: string): Promise<void> {
    await mutate((ref) =>
      trpc.review.editOrDeleteMessage.mutate({
        review: ref,
        threadId: openThread().id,
        messageId,
        action: "delete",
      }),
    );
    if (thread?.messages.length === 1) setActive(undefined);
  }

  /** Publish the open thread's saved local messages to the PR. */
  function publish(): Promise<void> {
    return mutate((ref) =>
      trpc.review.publishThread.mutate({ review: ref, threadId: openThread().id }),
    );
  }

  const threads = useMemo<LineThread[]>(
    () =>
      (data?.threads ?? []).map((entry) =>
        biffLineThread(entry, {
          id: `local:${entry.id}`,
          location: entry.attachment?.matched ? entry.attachment : entry.anchor,
          outdated: isOutdated(entry, snapshot),
          canResolve: true,
          author: (message) => localAuthor(message, entry, viewer),
          viewer,
        }),
      ),
    [data?.threads, snapshot.commitId, snapshot.baseCommitId, viewer],
  );
  const reads = useCommentReads(review, threads, data?.commentReads);
  const visibleThreads = useMemo(() => {
    const visible = new Set(
      data?.threads
        .filter((entry) => !isOutdated(entry, snapshot))
        .map((entry) => `local:${entry.id}`),
    );
    return reads.threads.filter((entry) => visible.has(entry.id));
  }, [reads.threads, data?.threads, snapshot.commitId, snapshot.baseCommitId]);

  return {
    threads: visibleThreads,
    allThreads: reads.threads,
    markRead: reads.markRead,
    ready: data !== undefined,
    open,
    openFollowUp,
    resolveThread,
    create,
    activityKey: resource.activityKey,
    /** The open thread when file comments embeds its composer. */
    activeThreadId: active?.embedded ? active.threadId : undefined,
    review,
    viewer,
    data,
    reads,
    active,
    thread,
    outdated,
    panelOpen,
    setPanelOpen,
    openFromList,
    close,
    save,
    toggleResolved,
    editMessage,
    deleteMessage,
    publish,
  };
}

/** Toggle the local comments drawer from a review's toolbar. */
export function LocalDiscussionButton(props: { local: LocalDiscussion }) {
  const local = props.local;
  if (!local.review) return null;
  return (
    <button onClick={() => local.setPanelOpen((open) => !open)}>
      Local comments ({local.data?.threads.length ?? 0})
    </button>
  );
}

/** Show the local comments drawer and a thread's composer when it opens as its own dialog. */
export function LocalDiscussionPanel(props: { local: LocalDiscussion }) {
  const local = props.local;
  const review = local.review;
  if (!review) return null;
  return (
    <>
      {local.panelOpen && (
        <DiscussionDrawer
          title="Local comments"
          closeLabel="Close local comments"
          activityKeys={[
            local.activityKey,
            local.data?.threads.length ? activityKeys.followUps(reviewAlias(review)) : undefined,
          ]}
          onClose={() => local.setPanelOpen(false)}
        >
          <section>
            <h3>Local comments ({local.data?.threads.length ?? 0})</h3>
            {!local.data?.threads.length && (
              <p>
                Select a diff line and press <kbd>c</kbd> to leave a local comment.
              </p>
            )}
            {local.data?.threads.map((entry) => (
              <section className="discussion-comment" key={entry.id}>
                <button onClick={() => local.openFromList(entry)}>
                  {entry.anchor.path}:{entry.anchor.line} · {entry.resolved ? "Resolved" : "Open"}
                  {local.outdated(entry) ? " · Outdated snapshot" : ""}
                </button>
                <ThreadPublication thread={entry} />
                <FollowUpButton review={review} thread={`local:${entry.id}`} />
                <button className="comment-preview" onClick={() => local.openFromList(entry)}>
                  <Markdown body={entry.messages[0].body} preview />
                </button>
              </section>
            ))}
          </section>
        </DiscussionDrawer>
      )}
      {!local.active?.embedded && <BiffThreadComposer local={local} />}
    </>
  );
}

/** Show the open Biff thread with its reply composer. */
export function BiffThreadComposer(props: { local: LocalDiscussion }) {
  const local = props.local;
  const review = local.review;
  const active = local.active;
  const thread = local.thread;
  if (!review || !active) return null;
  const alias = reviewAlias(review);
  const reviewId = local.data?.identity?.id ?? alias;
  return (
    <BiffThreadDialog
      key={`${alias}:${active.threadId ?? JSON.stringify(active.line)}`}
      reads={local.reads}
      readThread={local.reads.threads.find((entry) => entry.id === `local:${thread?.id}`)}
      draftKey={`biff-local-comment:${reviewId}:${thread?.id ?? JSON.stringify(active.line)}`}
      alias={alias}
      selection={active}
      thread={thread}
      viewer={local.viewer}
      outdated={Boolean(thread && local.outdated(thread))}
      followUpReview={review}
      publication={{ pr: local.data?.identity?.pr, onPublish: local.publish }}
      onClose={local.close}
      onSave={(body, submissionId) => local.save(active, body, submissionId)}
      onResolve={local.toggleResolved}
      onEdit={local.editMessage}
      onDelete={local.deleteMessage}
    />
  );
}

/**
 * Whether the thread is outdated: it isn't attached to this snapshot's head and base, so its old
 * lines can't be shown here.
 */
function isOutdated(thread: ReviewThread, snapshot: Snapshot): boolean {
  const attachment = thread.attachment;
  return attachment
    ? !attachment.matched ||
        attachment.commitId !== snapshot.commitId ||
        attachment.baseCommitId !== snapshot.baseCommitId
    : thread.anchor.commitId !== snapshot.commitId ||
        thread.anchor.baseCommitId !== snapshot.baseCommitId;
}

/** A published root must not hide the presence of local replies in the inline preview. */
function localAuthor(
  message: ReviewMessage,
  thread: ReviewThread,
  viewer: string | undefined,
): string {
  const status = message.published
    ? `GitHub${thread.messages.some((entry) => !entry.published) ? " · Local" : ""}`
    : "Local";
  return `${messageAuthor(message, viewer)} · ${status}`;
}

/**
 * The newer of two discussions, by version, when both belong to the same review.
 *
 * Linking a local review to its PR can move the discussion to another review. Versions start over
 * there, so a discussion from a different review always replaces the current one.
 */
function latestDiscussion(current: Discussion | undefined, incoming: Discussion): Discussion {
  return current?.identity?.id === incoming.identity?.id
    ? latestVersion(current, incoming)
    : incoming;
}
