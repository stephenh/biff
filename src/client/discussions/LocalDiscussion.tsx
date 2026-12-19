import { useEffect, useMemo, useState } from "react";
import {
  threadLocation,
  type Discussion,
  type ReviewThread,
} from "../../shared/discussions/discussion";
import type { LocalSnapshot } from "../../shared/workingCopies/workingCopies";
import {
  anchorComment,
  commentHunks,
  followComment,
  needsSessionMatch,
  sessionThread,
  type CommentHunks,
} from "../../shared/discussions/commentHunks";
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
  draftNeedsLine,
} from "./BiffThreadDialog";
import { Markdown } from "../ui/Markdown";

interface Snapshot {
  commitId?: string;
  baseCommitId?: string;
  session?: LocalSnapshot;
}

interface OpenComment extends CommentSelection {
  /** Scope a new question to this comparison because a push can replace the selected line. */
  questionKey?: string;
  /** Keep matching from the code the reader chose, even across several agent edits. */
  source?: LocalSnapshot;
  choosing?: boolean;
  unmatched?: boolean;
}

export type LocalDiscussion = ReturnType<typeof useLocalDiscussion>;

/**
 * Load and change a review's Biff threads, which a local review and its PR share.
 *
 * In an agent session, the reader's draft and saved threads follow their code across snapshots.
 * The drawer keeps outdated threads accessible when the code no longer matches.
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
  const [active, setActive] = useState<OpenComment>();
  const [panelOpen, setPanelOpen] = useState(false);
  const allData = resource.data;
  const session = snapshot.session;
  const pr = review && "repo" in review ? review : undefined;
  const comparison = `${alias}:${snapshot.baseCommitId}:${snapshot.commitId}`;
  // Recheck on closing the private composer, before Update available can switch comparisons.
  // Replies follow an existing thread and remain reachable across pushes.
  const hasUnsentQuestion = useMemo(() => {
    if (!pr) return false;
    const prefix = `biff-local-comment:${comparison}:`;
    try {
      return Object.keys(localStorage).some(
        (key) => key.startsWith(prefix) && key.endsWith(":ai") && localStorage.getItem(key)?.trim(),
      );
    } catch {
      return false;
    }
  }, [comparison, active, pr]);
  const moved =
    active?.source &&
    session &&
    !active.threadId &&
    (active.source.selected.commit_id !== snapshot.commitId ||
      active.source.base?.commit_id !== snapshot.baseCommitId);
  const original = useCommentHunks(moved ? active.source?.patch : undefined);
  const current = useCommentHunks(
    session && (moved || needsSessionMatch(allData?.threads ?? [], session))
      ? session.patch
      : undefined,
  );
  const data = useMemo(
    () =>
      allData
        ? {
            ...allData,
            threads: allData.threads
              .filter(
                (thread) =>
                  !thread.discarded &&
                  (thread.kind === "biff" || (pr && thread.kind === "insight")),
              )
              .map((thread) => (session ? sessionThread(thread, session, current) : thread)),
          }
        : undefined,
    [allData, session, current, pr],
  );
  const thread = data?.threads.find((entry) => `local:${entry.id}` === active?.threadId);
  const locating = moved && (original === undefined || current === undefined);
  const followed =
    moved && original && current
      ? followComment(current, anchorComment(original, { ...active.line, body: "" }))
      : undefined;
  const needsLine = Boolean(active?.unmatched || (moved && !locating && !followed));
  const line = thread ? threadLocation(thread) : (followed ?? active?.line);

  // Close the dialog when the reader changes reviews, not when the agent refreshes this one.
  useEffect(() => {
    setActive(undefined);
  }, [alias, session ? undefined : snapshot.commitId, session ? undefined : snapshot.baseCommitId]);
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
        path: selection.line.path,
        side: selection.line.side,
        line: selection.line.line,
        commitId,
        baseCommitId: snapshot.baseCommitId,
        snapshotId: session?.snapshotId,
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
    if (active?.choosing && selection.threadId) return;
    setPanelOpen(false);
    // Only an explicit choice lets a draft on replaced code start from a new snapshot.
    const unmatched =
      !selection.threadId &&
      !active?.choosing &&
      draftNeedsLine(draftKey(data?.identity?.id ?? alias, selection));
    setActive({ ...selection, source: unmatched ? undefined : session, unmatched });
  }

  /** Keep the conversation open after enqueueing. The discussion stream delivers the answer. */
  async function ask(
    selection: CommentSelection,
    body: string,
    submissionId: string,
    stillEditing: () => boolean,
  ) {
    const { commitId, baseCommitId } = snapshot;
    if (!pr || !commitId || !baseCommitId) throw new Error("Open the PR's full diff to ask AI.");
    const result = await trpc.insights.ask.mutate({
      pr,
      ...selection.line,
      commitId,
      baseCommitId,
      body,
      submissionId,
    });
    resource.setData(result);
    if (stillEditing()) {
      const created = result.threads.find(
        (entry) => entry.kind === "insight" && entry.messages[0]?.id === submissionId,
      );
      if (created) setActive({ ...selection, threadId: `local:${created.id}` });
    }
  }

  /** Both operations identify one attempt, so a delayed retry cannot affect a newer answer. */
  function controlRun(action: "cancel" | "retry") {
    if (!pr || !thread?.run) return;
    const input = { pr, threadId: thread.id, runId: thread.run.id };
    resource.mutate(
      `${action === "retry" ? "Retry" : "Cancel"} AI question · ${thread.anchor.path}:${thread.anchor.line}`,
      (current) =>
        current && {
          ...current,
          threads: current.threads.map((entry) =>
            entry.run?.id === input.runId
              ? {
                  ...entry,
                  run: { ...entry.run, status: action === "retry" ? "queued" : "cancelled" },
                }
              : entry,
          ),
        },
      () => trpc.insights[action].mutate(input),
    );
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
      line: threadLocation(entry),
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
    if (locating || needsLine) throw new Error("Choose a line on the current diff before saving.");
    if (selection.threadId && !thread) throw new Error("Comment thread not found");
    if (pr && thread?.kind === "insight") {
      return trpc.insights.reply
        .mutate({ pr, threadId: thread.id, body, submissionId })
        .then(resource.setData);
    }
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
          location: threadLocation(entry),
          outdated: isOutdated(entry, snapshot),
          canResolve: true,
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

  /** Pressing c must still offer Ask AI when a new GitHub thread appears on this line. */
  function hasQuestion(line: CommentSelection["line"]) {
    try {
      return Boolean(localStorage.getItem(questionKey(line))?.trim());
    } catch {
      // With storage disabled there is no saved question to reopen.
      return false;
    }
  }

  /** A private draft belongs to the selected code and stays separate from GitHub comments. */
  function questionKey(line: CommentSelection["line"]) {
    return `${draftKey(comparison, { line })}:ai`;
  }

  return {
    threads: visibleThreads,
    allThreads: reads.threads,
    markRead: reads.markRead,
    ready: data !== undefined,
    open,
    openFollowUp,
    resolveThread,
    ask,
    controlRun,
    hasQuestion,
    hasUnsentQuestion,
    startQuestion: (selection: CommentSelection) =>
      setActive({
        ...selection,
        threadId: undefined,
        questionKey: questionKey(selection.line),
      }),
    pr,
    activityKey: resource.activityKey,
    /** The open thread when file comments embeds its composer. */
    activeThreadId: active?.embedded ? active.threadId : undefined,
    review,
    viewer,
    data,
    reads,
    active,
    line,
    locating,
    needsLine,
    chooseLine: (choosing: boolean) => setActive((entry) => entry && { ...entry, choosing }),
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
            {local.data?.threads.map((entry) => {
              const location = threadLocation(entry);
              return (
                <section className="discussion-comment" key={entry.id}>
                  <button onClick={() => local.openFromList(entry)}>
                    {location.path}:{location.line} · {entry.resolved ? "Resolved" : "Open"}
                    {local.outdated(entry) ? " · Outdated snapshot" : ""}
                  </button>
                  <ThreadPublication thread={entry} />
                  <FollowUpButton review={review} thread={`local:${entry.id}`} />
                  <button className="comment-preview" onClick={() => local.openFromList(entry)}>
                    <Markdown
                      body={entry.messages[0].body}
                      hideImages={entry.kind === "insight"}
                      preview
                    />
                  </button>
                </section>
              );
            })}
          </section>
        </DiscussionDrawer>
      )}
      {local.active?.choosing && (
        <p role="status">
          Select a new line and press <kbd>c</kbd> to move your draft.{" "}
          <button onClick={() => local.chooseLine(false)}>Back to draft</button>
        </p>
      )}
      {!local.active?.embedded && <BiffThreadComposer local={local} />}
    </>
  );
}

/** Show the open Biff thread with its reply composer. */
export function BiffThreadComposer(props: { local: LocalDiscussion; docked?: boolean }) {
  const local = props.local;
  const review = local.review;
  const active = local.active;
  const thread = local.thread;
  if (!review || !active || !local.line) return null;
  const selection = { ...active, line: local.line, docked: props.docked };
  const alias = reviewAlias(review);
  // Once the conversation exists, follow-ups must use the same key as a reopened thread.
  const questionKey = !thread ? active.questionKey : undefined;
  const insight = Boolean(questionKey) || thread?.kind === "insight";
  const reviewId = local.data?.identity?.id ?? alias;
  return (
    <BiffThreadDialog
      key={`${alias}:${active.threadId ?? (insight ? "ask" : "new")}`}
      reads={local.reads}
      readThread={local.reads.threads.find((entry) => entry.id === `local:${thread?.id}`)}
      draftKey={questionKey ?? draftKey(reviewId, selection) + (insight ? ":ai" : "")}
      alias={alias}
      selection={selection}
      choosing={active.choosing}
      locating={local.locating}
      onChooseLine={local.needsLine ? () => local.chooseLine(true) : undefined}
      thread={thread}
      viewer={local.viewer}
      outdated={local.needsLine || Boolean(thread && local.outdated(thread))}
      followUpReview={review}
      publication={insight ? undefined : { pr: local.data?.identity?.pr, onPublish: local.publish }}
      insight={
        insight && local.pr
          ? {
              pr: local.pr,
              control: local.controlRun,
              activityKey: local.activityKey,
            }
          : undefined
      }
      onClose={local.close}
      onSave={(body, id, stillEditing) =>
        insight && !thread
          ? local.ask(selection, body, id, stillEditing)
          : local.save(selection, body, id)
      }
      onResolve={local.toggleResolved}
      onEdit={local.editMessage}
      onDelete={local.deleteMessage}
    />
  );
}

/** Replies follow the thread ID. New drafts follow the selected line. */
function draftKey(reviewId: string | undefined, selection: CommentSelection) {
  const { path, line, side } = selection.line;
  const target = selection.threadId?.slice("local:".length) ?? JSON.stringify({ path, line, side });
  return `biff-local-comment:${reviewId}:${target}`;
}

/**
 * Ignore earlier results if the agent refreshes again while Biff hashes the patch.
 *
 * `undefined` means still loading. If parsing fails, `null` lets the reader choose a line.
 */
function useCommentHunks(patch: string | undefined) {
  const [result, setResult] = useState<{ patch: string; diff: CommentHunks | null }>();
  useEffect(() => {
    if (patch === undefined) return;
    let cancelled = false;
    void commentHunks(patch)
      .catch(() => null)
      .then((diff) => {
        if (!cancelled) setResult({ patch, diff });
      });
    return () => {
      cancelled = true;
    };
  }, [patch]);
  return result?.patch === patch ? result?.diff : undefined;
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
        attachment.baseCommitId !== (snapshot.baseCommitId ?? "")
    : thread.anchor.commitId !== snapshot.commitId ||
        thread.anchor.baseCommitId !== snapshot.baseCommitId;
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
