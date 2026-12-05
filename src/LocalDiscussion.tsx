import { useEffect, useMemo, useRef, useState } from "react";
import { CommentMessages } from "./CommentMessages";
import type { Discussion, ReviewMessage, ReviewThread } from "../shared/discussion";
import type { CommentSelection, LineThread } from "./lineComments";
import { latestVersion, useResource, resourceLabel } from "./api";
import { ActivityScope } from "./ActivityStatus";
import { useSaveFeedback } from "./useSaveFeedback";
import { EditableComment } from "./EditableComment";
import { useCommentReads } from "./useCommentReads";
import { CommentHeader } from "./CommentHeader";
import { ModalHeader } from "./ModalHeader";
import { FollowUpButton } from "./FollowUpButton";
import { CommentFrame } from "./CommentFrame";
import { subscribeDiscussion } from "./resourceEvents";
import type { ReviewRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";

interface Snapshot {
  commitId?: string;
  baseCommitId?: string;
}

/**
 * Share durable local threads between bookmark and PR views.
 *
 * Thread anchors stay on their recorded snapshot; the drawer keeps outdated threads accessible.
 */
export function useLocalDiscussion(
  review: ReviewRef | undefined,
  snapshot: Snapshot,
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
            threads: allData.threads.filter((thread) => !thread.kind && !thread.discarded),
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
    const result = await change(review);
    resource.setData(result);
    onChanged?.();
    if (result.publicationError) throw new Error(result.publicationError);
  }

  /** Record the exact base and head used by the visible diff. */
  async function create(selection: CommentSelection, body: string): Promise<void> {
    const commitId = snapshot.commitId;
    if (!commitId) throw new Error("Open All changes to comment on this review.");
    await mutate((ref) =>
      trpc.review.createThread.mutate({
        review: ref,
        ...selection.line,
        commitId,
        baseCommitId: snapshot.baseCommitId,
        body,
      }),
    );
  }

  /** The composer offers thread actions only once its thread exists; a thread removed meanwhile fails the action. */
  function openThread(): ReviewThread {
    if (!thread) throw new Error("Comment thread not found");
    return thread;
  }

  /** Existing local threads always use the local composer, even in a PR view. */
  function open(selection: CommentSelection) {
    setPanelOpen(false);
    setActive(selection);
  }

  /**
   * Resolve the recorded local thread without moving its anchor or discarding a reply draft.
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
        const result = await trpc.review.resolveLocalThread.mutate({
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

  const threads = useMemo<LineThread[]>(
    () =>
      (data?.threads ?? []).map((entry) => ({
        id: `local:${entry.id}`,
        location: entry.attachment?.matched ? entry.attachment : entry.anchor,
        outdated: isOutdated(entry, snapshot),
        resolved: entry.resolved,
        canResolve: true,
        canReopen: true,
        readKeys: entry.messages
          .filter((message) => message.author !== "user")
          .map((message) => `local:${message.id}`),
        comments: entry.messages.map((message) => ({
          id: message.sequence,
          readKey: `local:${message.id}`,
          own: message.author === "user",
          body: message.body,
          user: { login: localAuthor(message, entry) },
          html_url: message.published?.url ?? "",
        })),
      })),
    [data?.threads, snapshot.commitId, snapshot.baseCommitId],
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

  const controls = review && (
    <button onClick={() => setPanelOpen((open) => !open)}>
      Local comments ({data?.threads.length ?? 0})
    </button>
  );
  const discussion = review && (
    <section>
      <h3>Local comments ({data?.threads.length ?? 0})</h3>
      <ActivityScope scope={resource.activity} />
      {!data?.threads.length && (
        <p>
          Select a diff line and press <kbd>c</kbd> to leave a local comment.
        </p>
      )}
      {data?.threads.map((entry) => (
        <section className="discussion-comment" key={entry.id}>
          <button onClick={() => openFromList(entry)}>
            {entry.anchor.path}:{entry.anchor.line} · {entry.resolved ? "Resolved" : "Open"}
            {isOutdated(entry, snapshot) ? " · Outdated snapshot" : ""}
          </button>
          <ThreadPublication thread={entry} />
          <FollowUpButton review={review} thread={`local:${entry.id}`} />
          <button className="comment-preview" onClick={() => openFromList(entry)}>
            <Markdown body={entry.messages[0].body} preview />
          </button>
        </section>
      ))}
    </section>
  );
  const composer = review && active && (
    <LocalThreadDialog
      reads={reads}
      key={`${alias}:${active.threadId ?? JSON.stringify(active.line)}`}
      review={review}
      reviewId={data?.identity.id ?? reviewAlias(review)}
      selection={active}
      thread={thread}
      outdated={Boolean(thread && isOutdated(thread, snapshot))}
      pr={data?.identity.pr}
      onClose={() => setActive(undefined)}
      onSave={(body) =>
        thread
          ? mutate((ref) =>
              trpc.review.replyToThread.mutate({ review: ref, threadId: thread.id, body }),
            )
          : create(active, body)
      }
      onResolve={() =>
        mutate((ref) =>
          trpc.review.resolveLocalThread.mutate({
            review: ref,
            threadId: openThread().id,
            resolved: !openThread().resolved,
            keys: openThread().messages.map((message) => `local:${message.id}`),
          }),
        )
      }
      onEdit={(messageId, body) =>
        mutate((ref) =>
          trpc.review.changeThreadMessage.mutate({
            review: ref,
            threadId: openThread().id,
            messageId,
            action: "edit",
            body,
          }),
        )
      }
      onDelete={async (messageId) => {
        await mutate((ref) =>
          trpc.review.changeThreadMessage.mutate({
            review: ref,
            threadId: openThread().id,
            messageId,
            action: "delete",
          }),
        );
        if (thread?.messages.length === 1) setActive(undefined);
      }}
      onPublish={() =>
        mutate((ref) =>
          trpc.review.publishThread.mutate({ review: ref, threadId: openThread().id }),
        )
      }
    />
  );
  const content = review && (
    <>
      {panelOpen && (
        <aside
          className="review-panel"
          data-modal-scope
          aria-label="Local review discussion"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.defaultPrevented) setPanelOpen(false);
          }}
        >
          <ModalHeader
            title="Local comments"
            closeLabel="Close local comments"
            onClose={() => setPanelOpen(false)}
          />
          {discussion}
        </aside>
      )}
      {!active?.embedded && composer}
    </>
  );
  function openFollowUp(id: string) {
    const entry = data?.threads.find((thread) => `local:${thread.id}` === id);
    if (entry) openFromList(entry);
  }
  return {
    threads: visibleThreads,
    allThreads: reads.threads,
    markRead: reads.markRead,
    ready: data !== undefined,
    error: resource.error,
    retry: resource.refresh,
    open,
    openFollowUp,
    resolveThread,
    create,
    scope: resource.activity,
    controls,
    content,
    activeThreadId: active?.embedded ? active.threadId : undefined,
    commentContent: active?.embedded ? composer : undefined,
    discussion,
  };
}

/**
 * Keep saving locally and publishing to GitHub visibly separate.
 *
 * Every message carries its own publication status so a new local reply cannot look published.
 */
function LocalThreadDialog(props: {
  reads: ReturnType<typeof useCommentReads>;
  review: ReviewRef;
  reviewId: string;
  selection: CommentSelection;
  thread?: ReviewThread;
  outdated: boolean;
  pr?: string;
  onClose(): void;
  onSave(body: string): Promise<void>;
  onResolve(): Promise<void>;
  onPublish(): Promise<void>;
  onEdit(messageId: string, body: string): Promise<void>;
  onDelete(messageId: string): Promise<void>;
}) {
  const composer = useRef<HTMLTextAreaElement>(null);
  const key = `biff-local-comment:${props.reviewId}:${props.thread?.id ?? JSON.stringify(props.selection.line)}`;
  const [body, setBody] = useState(() => {
    try {
      return localStorage.getItem(key) ?? "";
    } catch {
      return "";
    }
  });
  const [draftError, setDraftError] = useState("");
  const [lastAction, setLastAction] = useState<"save" | "resolve" | "publish">();
  const { busy, setBusy, setError } = useSaveFeedback(
    key,
    `Save local comment · ${props.selection.line.path}:${props.selection.line.line}`,
    () => {
      if (lastAction) void act(lastAction);
    },
  );
  const pending = props.thread?.messages.filter((message) => !message.published).length ?? 0;

  /** Failed saves/publications keep the local thread and draft available for retry. */
  async function act(action: "save" | "resolve" | "publish") {
    const thread = props.reads.threads.find((entry) => entry.id === `local:${props.thread?.id}`);
    setBusy(true);
    setError("");
    setLastAction(action);
    try {
      if (action === "publish") await props.onPublish();
      else if (action === "resolve") {
        await props.onResolve();
        props.onClose();
      } else {
        await props.onSave(body);
        // A failed reply acknowledges nothing; a successful reply reads only its displayed snapshot.
        if (thread) props.reads.markRead(thread);
        setBody("");
        try {
          localStorage.removeItem(key);
        } catch {
          /* The durable save already succeeded. */
        }
        props.onClose();
        props.selection.onSubmitted?.();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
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
        title={props.thread ? "Local comment thread" : "New comment"}
        line={props.selection.line}
        embedded={props.selection.embedded}
        reviewWide={props.selection.reviewWide}
        outdated={props.outdated}
        busy={busy}
        onClose={props.onClose}
        status={
          props.thread ? (
            <ThreadPublication thread={props.thread} />
          ) : (
            <span className="comment-visibility local" title="Not published to GitHub">
              Local
            </span>
          )
        }
      />
      <div className="comment-body">
        {props.outdated && props.thread && (
          <pre className="review-excerpt">{props.thread.anchor.excerpt}</pre>
        )}
        <CommentMessages
          thread={props.reads.threads.find((entry) => entry.id === `local:${props.thread?.id}`)}
          reads={props.reads}
        >
          {props.thread?.messages.map((message) => (
            <article className="discussion-comment" key={message.id}>
              <EditableComment
                scope={`${reviewAlias(props.review)}:${message.id}`}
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
            </article>
          ))}
        </CommentMessages>
        <ActivityScope scope={key} />
        <label className="comment-composer">
          {props.thread ? "Local reply" : "Local comment"}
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
                  "Draft could not be saved in this browser. Keep the dialog open until saving.",
                );
              }
            }}
          />
        </label>
        {draftError && <p role="alert">{draftError}</p>}
        <div className="comment-actions">
          <button
            className="primary"
            disabled={busy || !body.trim()}
            onClick={() => void act("save")}
          >
            Save locally
          </button>
          {props.thread && !props.selection.embedded && (
            <button disabled={busy} onClick={() => void act("resolve")}>
              {props.thread.resolved ? "Reopen thread" : "Resolve thread"}
            </button>
          )}
          {props.thread && (
            <FollowUpButton review={props.review} thread={`local:${props.thread.id}`} />
          )}
        </div>
        {props.thread && pending > 0 && (
          <div className="publication-action">
            {props.pr ? (
              <>
                <p>
                  Publish {pending} saved local {pending === 1 ? "message" : "messages"} to{" "}
                  <strong>{props.pr}</strong>.
                </p>
                <button disabled={busy} onClick={() => void act("publish")}>
                  Publish to PR
                </button>
              </>
            ) : (
              <p>Open the matching PR in Biff to enable publishing. This thread remains local.</p>
            )}
          </div>
        )}
      </div>
    </CommentFrame>
  );
}

/** Summarize mixed threads without presenting unpublished replies as already sent. */
function ThreadPublication(props: { thread: ReviewThread }) {
  const pending = props.thread.messages.filter(
    (message) => !message.published && !message.publicationPending,
  ).length;
  const uncertain = props.thread.messages.some((message) => message.publicationPending);
  const published = props.thread.messages.find((message) => message.published)?.published;
  return (
    <div>
      {published && (
        <span className="comment-visibility published">
          <a href={published.url} target="_blank" rel="noreferrer">
            GitHub
          </a>
        </span>
      )}
      {pending > 0 && (
        <>
          {" "}
          <span className="comment-visibility local">Local</span>
        </>
      )}
      {uncertain && (
        <p className="comment-visibility local">
          Publication unconfirmed · Retry Publish to PR to check GitHub.
        </p>
      )}
    </div>
  );
}

/** Publication is a receipt for this exact message, not a property inherited from its thread. */
export function MessagePublication(props: { message: ReviewMessage }) {
  return props.message.published ? (
    <>
      {" "}
      <span className="comment-visibility published">
        <a href={props.message.published.url} target="_blank" rel="noreferrer">
          GitHub
        </a>
      </span>
    </>
  ) : (
    <>
      {" "}
      <span className="comment-visibility local">
        {props.message.publicationPending ? "Publication unconfirmed" : "Local"}
      </span>
    </>
  );
}

/** Never reattach old coordinates to a different base/head pair. */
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
function localAuthor(message: ReviewMessage, thread: ReviewThread): string {
  const status = message.published
    ? `GitHub${thread.messages.some((entry) => !entry.published) ? " · Local" : ""}`
    : message.publicationPending
      ? "Publication unconfirmed"
      : "Local";
  return `${message.author === "agent" ? "Agent" : "You"} · ${status}`;
}
import { Markdown } from "./Markdown";

/** Linking a review changes its canonical owner; revisions are ordered only within that owner. */
function latestDiscussion(current: Discussion | undefined, incoming: Discussion): Discussion {
  return current?.identity.id === incoming.identity.id
    ? latestVersion(current, incoming)
    : incoming;
}
