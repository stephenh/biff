import { useRef, useState } from "react";
import type { ReviewMessage, ReviewThread } from "../shared/discussion";
import type { ReviewRef } from "../server/trpc/refs";
import type { CommentSelection, LineThread } from "./lineComments";
import type { useCommentReads } from "./useCommentReads";
import { ActivityScope } from "./ActivityStatus";
import { backgroundWrite } from "./backgroundWrite";
import { CommentFrame } from "./CommentFrame";
import { CommentHeader } from "./CommentHeader";
import { CommentMessages } from "./CommentMessages";
import { EditableComment } from "./EditableComment";
import { FollowUpButton } from "./FollowUpButton";
import { Markdown } from "./Markdown";

/**
 * Show one local thread with a reply composer, for local reviews, PR views, and agent sessions.
 *
 * Saving locally and publishing to GitHub stay visibly separate. Every message carries its own
 * publication status, so a new local reply cannot look published. The reply text survives a
 * refresh in localStorage until the server saves it.
 */
export function LocalThreadDialog(props: {
  reads: ReturnType<typeof useCommentReads>;
  /** The thread as `reads` annotates it, which a successful reply marks read. */
  readThread?: LineThread;
  /** The localStorage key that keeps the unsaved reply. */
  draftKey: string;
  /** Prefixes each message's Activity scope while it is edited. */
  messageScope: string;
  selection: CommentSelection;
  thread?: ReviewThread;
  outdated: boolean;
  /** A finished agent session shows its messages but takes no new ones. */
  finished?: boolean;
  followUpReview?: ReviewRef;
  /** Reviews that can publish pass the PR to publish to, which is missing until the PR is open in Biff. */
  publication?: { pr?: string; onPublish(): Promise<void> };
  onClose(): void;
  /** Save the text; `submissionId` lets the server ignore a repeat of the same message. */
  onSave(body: string, submissionId: string): Promise<void>;
  /** Resolve or reopen the thread in the background. */
  onResolve(): void;
  onEdit(messageId: string, body: string): Promise<void>;
  onDelete(messageId: string): Promise<void>;
}) {
  const composer = useRef<HTMLTextAreaElement>(null);
  const key = props.draftKey;
  const [body, setBody] = useState(() => {
    try {
      return localStorage.getItem(key) ?? "";
    } catch {
      return "";
    }
  });
  const [draftError, setDraftError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = props.thread?.messages.filter((message) => !message.published).length ?? 0;
  const followUp = props.thread && props.followUpReview && (
    <FollowUpButton review={props.followUpReview} thread={`local:${props.thread.id}`} />
  );

  /** Failed saves/publications keep the local thread and draft available; Activity offers Retry. */
  function act(action: "save" | "publish") {
    const thread = props.readThread;
    const text = body;
    const submissionId = submissionFor(key, text);
    backgroundWrite({
      id: key,
      scope: key,
      label:
        action === "publish"
          ? `Publish local thread · ${props.selection.line.path}:${props.selection.line.line}`
          : `Save local comment · ${props.selection.line.path}:${props.selection.line.line}`,
      send: async () => {
        setBusy(true);
        try {
          if (action === "publish") await props.publication?.onPublish();
          else {
            await props.onSave(text, submissionId);
            // A failed reply acknowledges nothing; a successful reply reads only its displayed snapshot.
            // Keeping receipts separate from the reply means a receipt retry cannot post it twice.
            if (thread) props.reads.markRead(thread);
            setBody("");
            try {
              localStorage.removeItem(key);
              localStorage.removeItem(`${key}:submission`);
            } catch {
              /* The durable save already succeeded. */
            }
            props.onClose();
            props.selection.onSubmitted?.();
          }
        } finally {
          setBusy(false);
        }
      },
    });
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
        <CommentMessages thread={props.readThread} reads={props.reads}>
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
                  scope={`${props.messageScope}:${message.id}`}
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
        {props.finished ? (
          followUp && <div className="comment-actions">{followUp}</div>
        ) : (
          <>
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
                disabled={busy || !body.trim() || (!props.thread && props.outdated)}
                onClick={() => act("save")}
              >
                Save locally
              </button>
              {props.thread && !props.selection.embedded && (
                <button
                  onClick={() => {
                    props.onResolve();
                    props.onClose();
                  }}
                >
                  {props.thread.resolved ? "Reopen thread" : "Resolve thread"}
                </button>
              )}
              {followUp}
            </div>
          </>
        )}
        {props.publication && props.thread && pending > 0 && (
          <div className="publication-action">
            {props.publication.pr ? (
              <>
                <p>
                  Publish {pending} saved local {pending === 1 ? "message" : "messages"} to{" "}
                  <strong>{props.publication.pr}</strong>.
                </p>
                <button disabled={busy} onClick={() => act("publish")}>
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

/**
 * Give each composed message one submission ID, kept beside its draft until the server saves it.
 *
 * Retry, a second click, or a reload after a lost response sends the same ID for the same text, so
 * the server adds the message once. Changed text is a new message and gets a new ID.
 */
function submissionFor(draftKey: string, body: string): string {
  const key = `${draftKey}:submission`;
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null") as {
      id: string;
      body: string;
    } | null;
    if (saved?.body === body) return saved.id;
  } catch {
    /* Without storage, the ID still lasts for this click and its Retry. */
  }
  const id = crypto.randomUUID();
  try {
    localStorage.setItem(key, JSON.stringify({ id, body }));
  } catch {
    /* As above. */
  }
  return id;
}

/** Summarize mixed threads without presenting unpublished replies as already sent. */
export function ThreadPublication(props: { thread: ReviewThread }) {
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
function MessagePublication(props: { message: ReviewMessage }) {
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

/**
 * Show a durable local thread in the shared line-comment UI.
 *
 * Local reviews and agent sessions name, place, and label the same threads differently, so the
 * caller chooses those. Only messages from somebody other than the reader need reading.
 */
export function localLineThread(
  entry: ReviewThread,
  options: {
    id: string;
    location: LineThread["location"];
    outdated?: boolean;
    /** Whether the reader may resolve and reopen the thread. */
    canResolve: boolean;
    author(message: ReviewMessage): string;
  },
): LineThread {
  return {
    id: options.id,
    location: options.location,
    outdated: options.outdated,
    resolved: entry.resolved,
    canResolve: options.canResolve,
    canReopen: options.canResolve,
    readKeys: entry.messages
      .filter((message) => message.author !== "user")
      .map((message) => `local:${message.id}`),
    comments: entry.messages.map((message) => ({
      id: message.sequence,
      readKey: `local:${message.id}`,
      own: message.author === "user",
      body: message.body,
      user: { login: options.author(message) },
      html_url: message.published?.url ?? "",
    })),
  };
}
