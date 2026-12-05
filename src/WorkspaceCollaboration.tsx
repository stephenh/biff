import { useEffect, useState } from "react";
import type { ReviewSession } from "../shared/reviewSession";
import type { WorkspaceReviewRef } from "../server/trpc/refs";
import { WorkspaceReviewView } from "./WorkspaceReview";
import type { CommentSelection, LineThread } from "./lineComments";
import { useCommentReads } from "./useCommentReads";
import { FollowUpButton } from "./FollowUpButton";
import { useLocation } from "wouter";
import { useActivity } from "./activity";
import { DiscussionDrawer } from "./DiscussionDrawer";
import { LocalThreadDialog } from "./LocalThreadDialog";
import { localLineThread } from "./LocalThreadDialog";
import { Markdown } from "./Markdown";
import { subscribeAgentReview } from "./resourceEvents";
import { backgroundWrite } from "./backgroundWrite";
import { trpc } from "./trpc";

/** Keep a review open while the agent edits code and replies to local threads. */
export function WorkspaceCollaboration(props: { id: string; workspaceId: string }) {
  const [, navigate] = useLocation();
  const [review, setReview] = useState<ReviewSession>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useActivity({
    label: "Connect to collaborative review",
    loading: !review,
    error,
    retry: () => setAttempt((value) => value + 1),
  });
  const [discussion, setDiscussion] = useState(false);
  const [active, setActive] = useState<
    CommentSelection & { commitId: string; baseCommitId?: string }
  >();
  const allThreads: LineThread[] = (review?.threads ?? []).map((entry) =>
    localLineThread(entry, {
      id: entry.id,
      location: entry.anchor,
      canResolve: !review?.finished,
      author: (message) => (message.author === "agent" ? "Agent" : "You"),
    }),
  );
  const reads = useCommentReads({ session: props.id }, allThreads, review?.commentReads);

  useEffect(() => {
    const controller = new AbortController();
    const unsubscribe = subscribeAgentReview(
      props.id,
      (next) => {
        acceptReview(next);
        setError("");
      },
      () => setError("Review connection interrupted. Reconnecting…"),
    );

    trpc.agentReview.get
      .query({ id: props.id }, { signal: controller.signal })
      .then(async (current) => {
        // Show the saved diff without waiting for the stream or a fresh working-copy capture.
        acceptReview(current);
        // Reloading the workspace picks up edits; finished discussions keep their final snapshot.
        if (!current.finished && !controller.signal.aborted) {
          acceptReview(
            await trpc.agentReview.refresh.mutate({ id: props.id }, { signal: controller.signal }),
          );
        }
      })
      .catch((cause: Error) => {
        if (!controller.signal.aborted) setError(cause.message);
      });
    return () => {
      controller.abort();
      unsubscribe();
    };

    /** Keep delayed HTTP snapshots from overriding newer stream events. */
    function acceptReview(next: ReviewSession) {
      if (controller.signal.aborted) return;
      setReview((current) => (!current || next.sequence >= current.sequence ? next : current));
      if (next.finished) unsubscribe();
    }
  }, [props.id, attempt]);

  /** Sequence checks prevent a slow write's answer from replacing a newer stream event. */
  async function accept(write: Promise<ReviewSession>) {
    const next = await write;
    setReview((current) => (!current || next.sequence >= current.sequence ? next : current));
  }

  /**
   * Resolve a thread from the file comments list without making the reader wait.
   *
   * The thread changes now, and resolving reads its messages. A failure reloads the session, so
   * the page shows what the server saved.
   */
  function resolveThread(target: LineThread, resolved: boolean) {
    const keys = target.comments.map((comment) => comment.readKey ?? `local:${comment.id}`);
    backgroundWrite({
      scope: `agent-review:${props.id}`,
      label: `Thread ${target.location.path}:${target.location.line}`,
      send: async () => {
        setReview(
          (current) =>
            current && {
              ...current,
              commentReads: resolved
                ? [...new Set([...(current.commentReads ?? []), ...keys])]
                : current.commentReads,
              threads: current.threads.map((thread) =>
                thread.id === target.id ? { ...thread, resolved } : thread,
              ),
            },
        );
        await accept(
          trpc.agentReview.resolve.mutate({ id: props.id, threadId: target.id, resolved, keys }),
        );
      },
      failed: () =>
        void accept(trpc.agentReview.get.query({ id: props.id })).catch((cause: Error) =>
          setError(cause.message),
        ),
    });
  }

  /** Edit or delete one of the user's messages in the open thread. */
  async function changeMessage(threadId: string | undefined, messageId: string, body?: string) {
    if (!threadId) throw new Error("Thread not found");
    await accept(
      trpc.agentReview.changeMessage.mutate({
        id: props.id,
        threadId,
        messageId,
        action: body === undefined ? "delete" : "edit",
        body,
      }),
    );
  }

  if (!review)
    return (
      <p className="muted">
        {error ? "Review unavailable. Open Activity to retry." : "Loading review…"}
      </p>
    );
  const snapshot = review.snapshot;
  if (snapshot.workspace.id !== props.workspaceId)
    return <p role="alert">This review belongs to a different workspace.</p>;
  const commitId = snapshot.selected.commit_id;
  const baseCommitId = snapshot.changes === "all" ? snapshot.base?.commit_id : undefined;
  const thread = review.threads.find((entry) => entry.id === active?.threadId);
  const visible = new Set(
    review.threads
      .filter(
        (entry) => entry.anchor.commitId === commitId && entry.anchor.baseCommitId === baseCommitId,
      )
      .map((entry) => entry.id),
  );
  const threads = reads.threads.filter((entry) => visible.has(entry.id));
  const followUpReview: WorkspaceReviewRef | undefined = snapshot.identity
    ? {
        workspace: snapshot.workspace.id,
        id: snapshot.progressScope || snapshot.selected.change_id,
      }
    : undefined;
  const composer = active && (
    <LocalThreadDialog
      key={`${active.threadId ?? `${active.line.path}:${active.line.side}:${active.line.line}`}:${active.commitId}:${active.baseCommitId}`}
      reads={reads}
      readThread={reads.threads.find((entry) => entry.id === thread?.id)}
      draftKey={`biff-review-draft:${review.id}:${thread?.id ?? JSON.stringify(active.line)}`}
      messageScope={review.id}
      followUpReview={followUpReview}
      selection={active}
      thread={thread}
      outdated={active.commitId !== commitId || active.baseCommitId !== baseCommitId}
      finished={review.finished}
      onClose={() => setActive(undefined)}
      onSave={async (body, submissionId) => {
        if (thread)
          await accept(
            trpc.agentReview.reply.mutate({
              id: props.id,
              threadId: thread.id,
              body,
              author: "user",
              submissionId,
            }),
          );
        else
          await accept(
            trpc.agentReview.createThread.mutate({
              ...active.line,
              id: props.id,
              commitId: active.commitId,
              baseCommitId: active.baseCommitId,
              body,
              submissionId,
            }),
          );
      }}
      onResolve={() => {
        const target = reads.threads.find((entry) => entry.id === thread?.id);
        if (target) resolveThread(target, !target.resolved);
      }}
      onEdit={(messageId, body) => changeMessage(thread?.id, messageId, body)}
      onDelete={async (messageId) => {
        await changeMessage(thread?.id, messageId);
        if (thread?.messages.length === 1) setActive(undefined);
      }}
    />
  );

  return (
    <WorkspaceReviewView
      id={snapshot.workspace.id}
      revision={snapshot.selected.change_id}
      data={snapshot}
      error={error || reads.error}
      comments={{
        inlineThreads: threads,
        threads: reads.threads.map((entry) => ({
          ...entry,
          outdated: !visible.has(entry.id),
        })),
        content: active?.embedded ? composer : undefined,
        activeId: active?.embedded ? active.threadId : undefined,
        onRead: reads.markRead,
        onResolve: resolveThread,
        scopes: [`agent-review:${props.id}`],
        onOpen: (selection) => {
          const anchor = review.threads.find((entry) => entry.id === selection.threadId)?.anchor;
          setActive({
            ...selection,
            commitId: anchor?.commitId ?? commitId,
            baseCommitId: anchor ? anchor.baseCommitId : baseCommitId,
          });
        },
        followUpThreadsReady: true,
        onOpenFollowUpThread: (id) => {
          const entry = review.threads.find((thread) => `local:${thread.id}` === id);
          if (entry)
            setActive({
              line: entry.anchor,
              threadId: entry.id,
              commitId: entry.anchor.commitId,
              baseCommitId: entry.anchor.baseCommitId,
            });
          else if (snapshot.identity?.pr)
            navigate(`/pr/${snapshot.identity.pr}?followUp=${encodeURIComponent(id)}`);
        },
      }}
      controls={
        <>
          <span className="muted">{review.finished ? "Finished" : "Agent connected"}</span>
          <button onClick={() => setDiscussion(true)}>Discussion ({review.threads.length})</button>
        </>
      }
    >
      {discussion && (
        <DiscussionDrawer
          title="Discussion"
          closeLabel="Close discussion"
          onClose={() => setDiscussion(false)}
        >
          {!review.threads.length && (
            <p>
              Select a diff line and press <kbd>c</kbd> to leave a comment.
            </p>
          )}
          {review.threads.map((entry) => (
            <section key={entry.id}>
              <button
                onClick={() => {
                  setDiscussion(false);
                  setActive({
                    line: entry.anchor,
                    threadId: entry.id,
                    commitId: entry.anchor.commitId,
                    baseCommitId: entry.anchor.baseCommitId,
                  });
                }}
              >
                {entry.anchor.path}:{entry.anchor.line} · {entry.resolved ? "Resolved" : "Open"}
                {entry.anchor.commitId !== commitId || entry.anchor.baseCommitId !== baseCommitId
                  ? " · Outdated"
                  : ""}
              </button>
              <Markdown body={entry.messages[0].body} />
              {followUpReview && (
                <FollowUpButton review={followUpReview} thread={`local:${entry.id}`} />
              )}
            </section>
          ))}
        </DiscussionDrawer>
      )}
      {!active?.embedded && composer}
    </WorkspaceReviewView>
  );
}
