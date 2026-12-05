import { useEffect, useRef, useState } from "react";
import type { ReviewThread } from "../shared/discussion";
import type { ReviewSession } from "../shared/reviewSession";
import type { WorkspaceReviewRef } from "../server/trpc/refs";
import { WorkspaceReviewView } from "./Reviews";
import type { CommentSelection, LineThread } from "./lineComments";
import { MessagePublication } from "./LocalDiscussion";
import { EditableComment } from "./EditableComment";
import { useCommentReads } from "./useCommentReads";
import { CommentHeader } from "./CommentHeader";
import { ModalHeader } from "./ModalHeader";
import { FollowUpButton } from "./FollowUpButton";
import { useLocation } from "wouter";
import { CommentFrame } from "./CommentFrame";
import { CommentMessages } from "./CommentMessages";
import { useActivity } from "./activity";
import { ActivityScope } from "./ActivityStatus";
import { useSaveFeedback } from "./useSaveFeedback";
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
  const allThreads: LineThread[] = (review?.threads ?? []).map((entry) => ({
    id: entry.id,
    location: entry.anchor,
    resolved: entry.resolved,
    canResolve: !review?.finished,
    canReopen: !review?.finished,
    readKeys: entry.messages
      .filter((message) => message.author !== "user")
      .map((message) => `local:${message.id}`),
    comments: entry.messages.map((message) => ({
      id: message.sequence,
      readKey: `local:${message.id}`,
      own: message.author === "user",
      body: message.body,
      user: { login: message.author === "agent" ? "Agent" : "You" },
      html_url: "",
    })),
  }));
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
    <LocalCommentDialog
      key={`${active.threadId ?? `${active.line.path}:${active.line.side}:${active.line.line}`}:${active.commitId}:${active.baseCommitId}`}
      followUpReview={followUpReview}
      reviewId={review.id}
      selection={active}
      thread={thread}
      outdated={active.commitId !== commitId || active.baseCommitId !== baseCommitId}
      finished={review.finished}
      onClose={() => setActive(undefined)}
      onPost={async (body) => {
        if (thread)
          await accept(
            trpc.agentReview.reply.mutate({
              id: props.id,
              threadId: thread.id,
              body,
              author: "user",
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
            }),
          );
      }}
      onResolve={async () => {
        if (thread)
          await accept(
            trpc.agentReview.resolve.mutate({
              id: props.id,
              threadId: thread.id,
              resolved: !thread.resolved,
              keys: thread.messages.map((message) => `local:${message.id}`),
            }),
          );
      }}
      reads={reads}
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
      viewer={{
        inlineThreads: threads,
        commentThreads: reads.threads.map((entry) => ({
          ...entry,
          outdated: !visible.has(entry.id),
        })),
        commentContent: active?.embedded ? composer : undefined,
        activeCommentId: active?.embedded ? active.threadId : undefined,
        onReadComment: reads.markRead,
        onResolveComment: resolveThread,
        commentScopes: [`agent-review:${props.id}`],
        onOpenComments: (selection) => {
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
        <aside
          className="review-panel"
          data-modal-scope
          aria-label="Local review discussion"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.defaultPrevented) setDiscussion(false);
          }}
        >
          <ModalHeader
            title="Discussion"
            closeLabel="Close discussion"
            onClose={() => setDiscussion(false)}
          />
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
        </aside>
      )}
      {!active?.embedded && composer}
    </WorkspaceReviewView>
  );
}

/** Preserve drafts across refreshes; posted messages live only in the daemon's review file. */
function LocalCommentDialog(props: {
  reads: ReturnType<typeof useCommentReads>;
  followUpReview?: WorkspaceReviewRef;
  reviewId: string;
  selection: CommentSelection;
  thread?: ReviewThread;
  outdated: boolean;
  finished: boolean;
  onClose(): void;
  onPost(body: string): Promise<void>;
  onResolve(): Promise<void>;
  onEdit(messageId: string, body: string): Promise<void>;
  onDelete(messageId: string): Promise<void>;
}) {
  const composer = useRef<HTMLTextAreaElement>(null);
  const key = `biff-review-draft:${props.reviewId}:${props.thread?.id ?? JSON.stringify(props.selection.line)}`;
  const [body, setBody] = useState(() => {
    try {
      return localStorage.getItem(key) || "";
    } catch {
      return "";
    }
  });
  const [draftError, setDraftError] = useState("");
  const lastResolve = useRef(false);
  const { busy, setBusy, setError } = useSaveFeedback(
    key,
    `Save local comment · ${props.selection.line.path}:${props.selection.line.line}`,
    () => void save(lastResolve.current),
  );
  /** Keep text in place on write failures so the user can retry. */
  async function save(resolve = false) {
    const thread = props.reads.threads.find((entry) => entry.id === props.thread?.id);
    lastResolve.current = resolve;
    setBusy(true);
    setError("");
    try {
      if (resolve) await props.onResolve();
      else {
        await props.onPost(body);
        // Keep receipts separate from the reply so a receipt retry cannot post it twice.
        if (thread) props.reads.markRead(thread);
        setBody("");
        try {
          localStorage.removeItem(key);
        } catch {
          /* Posting already succeeded. */
        }
        props.selection.onSubmitted?.();
      }
      props.onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save comment");
    } finally {
      setBusy(false);
    }
  }

  return (
    <CommentFrame
      selection={props.selection}
      label="Local comment thread"
      busy={busy}
      composer={composer}
      onClose={props.onClose}
    >
      <CommentHeader
        title={props.thread ? "Comment thread" : "New comment"}
        line={props.selection.line}
        embedded={props.selection.embedded}
        reviewWide={props.selection.reviewWide}
        outdated={props.outdated}
        busy={busy}
        onClose={props.onClose}
        status={
          <span className="comment-visibility local" title="Not published to GitHub">
            Local
          </span>
        }
      />
      <div className="comment-body">
        {props.outdated && props.thread && (
          <pre className="review-excerpt">{props.thread.anchor.excerpt}</pre>
        )}
        <CommentMessages
          thread={props.reads.threads.find((entry) => entry.id === props.thread?.id)}
          reads={props.reads}
        >
          {props.thread?.messages.map((message) => (
            <article className="discussion-comment" key={message.id}>
              {props.finished ? (
                <>
                  <div className="comment-author">
                    <strong>{message.author === "agent" ? "Agent" : "You"}</strong>
                    <MessagePublication message={message} />
                  </div>
                  <Markdown body={message.body} />
                </>
              ) : (
                <EditableComment
                  scope={`${props.reviewId}:${message.id}`}
                  own={message.author === "user"}
                  header={
                    <>
                      <strong>{message.author === "agent" ? "Agent" : "You"}</strong>
                      <MessagePublication message={message} />
                    </>
                  }
                  body={message.body}
                  onEdit={(body) => props.onEdit(message.id, body)}
                  onDelete={() => props.onDelete(message.id)}
                />
              )}
            </article>
          ))}
        </CommentMessages>
        <ActivityScope scope={key} />
        {props.thread && props.followUpReview && (
          <FollowUpButton review={props.followUpReview} thread={`local:${props.thread.id}`} />
        )}
        {!props.finished && (
          <>
            <label className="comment-composer">
              {props.thread ? "Reply" : "Comment"}
              <textarea
                ref={composer}
                placeholder={props.thread ? "Write a reply…" : "Write a comment…"}
                aria-label={props.thread ? "Thread reply" : "Inline comment"}
                value={body}
                onChange={(event) => {
                  setBody(event.target.value);
                  try {
                    localStorage.setItem(key, event.target.value);
                    setDraftError("");
                  } catch {
                    setDraftError(
                      "Draft could not be saved locally. Keep this dialog open until posting.",
                    );
                  }
                }}
              />
            </label>
            {draftError && <p role="alert">{draftError}</p>}
            <div className="comment-actions">
              <button
                className="primary"
                disabled={busy || !body.trim() || (!props.thread && props.outdated)}
                onClick={() => void save()}
              >
                Save locally
              </button>
              {props.thread && !props.selection.embedded && (
                <button disabled={busy} onClick={() => void save(true)}>
                  {props.thread.resolved ? "Reopen thread" : "Resolve thread"}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </CommentFrame>
  );
}
import { Markdown } from "./Markdown";
