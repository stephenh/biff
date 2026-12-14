import { useLayoutEffect, useRef, useState } from "react";
import type { ReviewMessage, ReviewThread } from "../../shared/discussions/discussion";
import type { ReviewRef } from "../../server/trpc/refs";
import type { CommentSelection, LineThread } from "./lineComments";
import type { useCommentReads } from "./useCommentReads";
import { activityKeys } from "../resources/activityKeys";
import { reviewAlias } from "../../shared/reviewAlias";
import { backgroundWrite } from "../resources/backgroundWrite";
import { CommentFrame } from "./CommentFrame";
import { CommentHeader } from "./CommentHeader";
import { CommentMessages } from "./CommentMessages";
import { EditableComment } from "./EditableComment";
import { FollowUpButton } from "../progress/FollowUpButton";
import { isJsonObject, readJson, writeJson } from "../resources/browserStorage";
import { useStableCallback } from "../ui/reactHooks";

/**
 * Show one Biff thread with a reply composer, for local reviews, PR views, and agent sessions.
 *
 * Saving locally and publishing to GitHub stay visibly separate. Every message carries its own
 * publication status, so a new local reply cannot look published. The reply text survives a
 * refresh in localStorage until the server saves it.
 */
export function BiffThreadDialog(props: {
  reads: ReturnType<typeof useCommentReads>;
  /** The thread as `reads` annotates it, which a successful reply marks read. */
  readThread?: LineThread;
  /** The localStorage key that keeps the unsaved reply. */
  draftKey: string;
  /** The review's alias, which each message's edit Activity key includes. */
  alias: string;
  selection: CommentSelection;
  thread?: ReviewThread;
  /** The reader's GitHub login, which tells their messages from other people's GitHub replies. */
  viewer?: string;
  outdated: boolean;
  choosing?: boolean;
  locating?: boolean;
  onChooseLine?(): void;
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
  // Retry belongs to the same Activity entry even when the draft moves to another storage key.
  const [activityKey] = useState(props.draftKey);
  const [key, setKey] = useState(props.draftKey);
  const [body, setBody] = useState(() => {
    try {
      return localStorage.getItem(key) ?? "";
    } catch {
      return "";
    }
  });
  const [draftError, setDraftError] = useState("");
  const [busy, setBusy] = useState(false);

  // Reopening the same line number must not silently accept replacement code.
  useLayoutEffect(() => {
    if (props.thread || props.locating || props.choosing) return;
    writeJson(`${key}:needsLine`, props.outdated && body ? true : undefined);
  }, [key, props.thread, props.locating, props.choosing, props.outdated, Boolean(body)]);

  // Move the saved text with the open dialog. Keep the old key during a save so its response
  // clears the right draft, and never overwrite another draft the reader left at the new line.
  useLayoutEffect(() => {
    const next = props.draftKey;
    if (busy || props.locating || props.outdated || next === key) return;
    try {
      if (localStorage.getItem(next)) return;
      if (body) localStorage.setItem(next, body);
      const submission = localStorage.getItem(`${key}:submission`);
      if (submission) localStorage.setItem(`${next}:submission`, submission);
      clearDraft(key);
      setKey(next);
    } catch {
      setDraftError("Draft could not be saved in this browser. Keep the dialog open until saving.");
    }
  }, [key, props.draftKey, props.locating, props.outdated, busy, body]);

  const pending = props.thread?.messages.filter((message) => !message.published).length ?? 0;
  const followUp = props.thread && props.followUpReview && (
    <FollowUpButton review={props.followUpReview} thread={`local:${props.thread.id}`} />
  );
  // The dialog's header shows this thread's saves, edits, reads, and follow-up flags.
  const threadActivityKeys = [
    activityKey,
    props.reads.activityKey,
    ...(props.thread?.messages ?? []).map((message) =>
      activityKeys.commentEdit(props.alias, message.id),
    ),
    props.thread && props.followUpReview
      ? activityKeys.followUps(reviewAlias(props.followUpReview))
      : undefined,
  ];

  // A retry sends the original request, but must clear the draft at its current location.
  const saved = useStableCallback((text: string) => {
    if (body !== text) return;
    setBody("");
    try {
      clearDraft(key);
    } catch {
      /* The durable save already succeeded. */
    }
    props.onClose();
    props.selection.onSubmitted?.();
  });

  /** Failed saves/publications keep the Biff thread and draft available; Activity offers Retry. */
  function act(action: "save" | "publish") {
    const thread = props.readThread;
    const text = body;
    const submissionId = submissionFor(key, text);
    backgroundWrite({
      id: activityKey,
      activityKey,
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
            // A failed reply marks nothing read; a saved one marks the displayed messages read.
            // Marking them read is a separate save, so retrying it can't post the reply twice.
            if (thread) props.reads.markRead(thread);
            saved(text);
          }
        } finally {
          setBusy(false);
        }
      },
    });
  }

  // Keep the textarea's state while the reader uses the diff to pick another line.
  if (props.choosing) return null;
  const input = (
    <label className="comment-composer">
      {!props.selection.docked && (props.thread ? "Local reply" : "Local comment")}
      <textarea
        rows={props.selection.docked ? 1 : undefined}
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
              "Draft could not be saved in this browser. Keep the comment open until saving.",
            );
          }
        }}
      />
    </label>
  );
  const send = (
    <button
      className="primary"
      disabled={busy || props.locating || !body.trim() || (!props.thread && props.outdated)}
      onClick={() => act("save")}
    >
      {props.selection.docked && props.followUpReview && "workingCopy" in props.followUpReview
        ? "Send"
        : "Save locally"}
    </button>
  );
  return (
    <CommentFrame
      selection={props.selection}
      label="Local comment thread"
      busy={busy}
      composer={composer}
      activityKeys={threadActivityKeys}
      onClose={props.onClose}
    >
      <CommentHeader
        title={props.thread ? "Local comment thread" : "New comment"}
        line={props.selection.line}
        embedded={props.selection.embedded}
        docked={props.selection.docked}
        reviewWide={props.selection.reviewWide}
        outdated={props.outdated}
        busy={busy}
        activityKeys={threadActivityKeys}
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
        {props.locating && <p role="status">Finding this line in the updated diff…</p>}
        {props.onChooseLine && (
          <p role="status">
            The diff changed and Biff couldn't identify this line.{" "}
            <button disabled={busy} onClick={props.onChooseLine}>
              Choose new line
            </button>
          </p>
        )}
        {props.outdated && props.thread && (
          <pre className="review-excerpt">{props.thread.anchor.excerpt}</pre>
        )}
        <CommentMessages thread={props.readThread} reads={props.reads}>
          {props.thread?.messages.map((message) => (
            <article className="discussion-comment" key={message.id}>
              <EditableComment
                activityKey={activityKeys.commentEdit(props.alias, message.id)}
                own={isReaderMessage(message, props.viewer)}
                header={
                  <>
                    <strong>{messageAuthor(message, props.viewer)}</strong>
                    <MessagePublication message={message} />
                  </>
                }
                body={message.body}
                locked={busy}
                onEdit={(body) => props.onEdit(message.id, body)}
                onDelete={() => props.onDelete(message.id)}
              />
            </article>
          ))}
        </CommentMessages>
        {!props.selection.docked && input}
        {draftError && <p role="alert">{draftError}</p>}
        <div className="comment-actions">
          {!props.selection.docked && send}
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
      {props.selection.docked && (
        <div className="comment-dock">
          {input}
          {send}
        </div>
      )}
    </CommentFrame>
  );
}

/** A draft on replaced code still needs a new line after the reader closes the dialog. */
export function draftNeedsLine(key: string) {
  return readJson(`${key}:needsLine`, (value): value is true => value === true);
}

/** Remove the saved draft and its retry and location information together. */
function clearDraft(key: string) {
  localStorage.removeItem(key);
  localStorage.removeItem(`${key}:submission`);
  localStorage.removeItem(`${key}:needsLine`);
}

/**
 * Give each composed message one submission ID, kept beside its draft until the server saves it.
 *
 * Retry, a second click, or a reload after a lost response sends the same ID for the same text, so
 * the server adds the message once. Changed text is a new message and gets a new ID.
 */
function submissionFor(draftKey: string, body: string): string {
  const key = `${draftKey}:submission`;
  const saved = readJson(key, isSubmission);
  if (saved?.body === body) return saved.id;
  const id = crypto.randomUUID();
  // Without storage, the ID still lasts for this click and its Retry.
  writeJson(key, { id, body });
  return id;
}

/** Summarize mixed threads without presenting unpublished replies as already sent. */
export function ThreadPublication(props: { thread: ReviewThread }) {
  const pending = props.thread.messages.filter((message) => !message.published).length;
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
    </div>
  );
}

/**
 * Whether this message is on GitHub, with a link when it is.
 *
 * Each message has its own state, apart from its thread.
 */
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
      <span className="comment-visibility local">Local</span>
    </>
  );
}

/**
 * Show a durable Biff thread in the shared line-comment UI.
 *
 * Local reviews and agent sessions name, place, and label the same threads differently, so the
 * caller chooses those. Only messages from somebody other than the reader need reading.
 *
 * A GitHub reply from somebody else uses the read key a GitHub thread's message would, such as
 * `github:8`. The inbox counts unread messages by that key, so marking the reply read here also
 * clears it there. Biff's own messages, including the agent's, keep `local:` keys, which stay the
 * same after publication.
 */
export function biffLineThread(
  entry: ReviewThread,
  options: {
    id: string;
    location: LineThread["location"];
    outdated?: boolean;
    /** Whether the reader may resolve and reopen the thread. */
    canResolve: boolean;
    author(message: ReviewMessage): string;
    /** The reader's GitHub login; see `messageAuthor`. */
    viewer?: string;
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
      .filter((message) => !isReaderMessage(message, options.viewer))
      .map((message) => readKey(message, options.viewer)),
    comments: entry.messages.map((message) => ({
      id: message.sequence,
      readKey: readKey(message, options.viewer),
      own: isReaderMessage(message, options.viewer),
      body: message.body,
      user: { login: options.author(message) },
      html_url: message.published?.url ?? "",
    })),
  };
}

/**
 * Who wrote a message: "Agent", "You", or the GitHub login of somebody else.
 *
 * The import saves each GitHub reply with its author's login. It also gives the reader's own
 * published messages the reader's login, so only `viewer` tells the two apart. Without a viewer,
 * such as in a working copy's review, every message that isn't the agent's counts as the reader's.
 */
export function messageAuthor(message: ReviewMessage, viewer: string | undefined): string {
  if (message.author === "agent") return "Agent";
  return otherLogin(message, viewer) ?? "You";
}

/** Whether the reader wrote a message, so it needs no reading and they may edit it. */
function isReaderMessage(message: ReviewMessage, viewer: string | undefined): boolean {
  return message.author === "user" && !otherLogin(message, viewer);
}

/**
 * The GitHub login of a message somebody other than the reader wrote, or undefined.
 *
 * GitHub logins ignore case, so "Reviewer" and "reviewer" are the same person. A message Biff
 * hasn't imported has no login, so it is always the reader's or the agent's.
 */
function otherLogin(message: ReviewMessage, viewer: string | undefined): string | undefined {
  return message.login && viewer && message.login.toLowerCase() !== viewer.toLowerCase()
    ? message.login
    : undefined;
}

/** The read key: `github:<id>` for somebody else's GitHub reply, otherwise `local:<message id>`. */
function readKey(message: ReviewMessage, viewer: string | undefined): string {
  return otherLogin(message, viewer) && message.published
    ? `github:${message.published.id}`
    : `local:${message.id}`;
}

/** Whether a saved value is a submission ID with the text it was made for. */
function isSubmission(value: unknown): value is { id: string; body: string } {
  return isJsonObject(value) && typeof value.id === "string" && typeof value.body === "string";
}
