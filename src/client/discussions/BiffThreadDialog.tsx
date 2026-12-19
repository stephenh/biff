import { Fragment, useLayoutEffect, useRef, useState } from "react";
import {
  runActive,
  type ReviewMessage,
  type ReviewThread,
} from "../../shared/discussions/discussion";
import { InsightActions, InsightDraft, type InsightControls } from "../insights/InsightActions";
import type { ReviewRef } from "../../server/trpc/refs";
import type { CommentSelection, LineThread, ThreadMarker } from "./lineComments";
import type { useCommentReads } from "./useCommentReads";
import { activityKeys } from "../resources/activityKeys";
import { reviewAlias } from "../../shared/reviewAlias";
import { backgroundWrite } from "../resources/backgroundWrite";
import { CommentFrame } from "./CommentFrame";
import { CommentBadge, CommentHeader } from "./CommentHeader";
import { CommentMessages } from "./CommentMessages";
import { EditableComment } from "./EditableComment";
import { FollowUpButton } from "../progress/FollowUpButton";
import { isJsonObject, readJson, writeJson } from "../resources/browserStorage";
import { useStableCallback } from "../ui/reactHooks";

/**
 * Show one Biff thread with a reply composer, for local reviews, PR views, and agent sessions.
 *
 * Ordinary comments show publication status per message. Private AI conversations have no
 * editing or publishing controls. The reply text survives a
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
  insight?: InsightControls;
  onAsk?(body: string, submissionId: string, stillEditing: () => boolean): Promise<void>;
  onClose(): void;
  /** Save the text; `submissionId` lets the server ignore a repeat of the same message. */
  onSave(body: string, submissionId: string): Promise<void>;
  /** Resolve or reopen the thread in the background. */
  onResolve(): void;
  onEdit(messageId: string, body: string): Promise<void>;
  onDelete(messageId: string): Promise<void>;
}) {
  const composer = useRef<HTMLTextAreaElement>(null);
  const insight = props.insight;
  const running = props.thread?.run && runActive(props.thread.run);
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

  const { firstPublished, pending } = publicationState(props.thread);
  const mixed = firstPublished && pending > 0;
  const followUp = props.thread && props.followUpReview && (
    <FollowUpButton review={props.followUpReview} thread={`local:${props.thread.id}`} />
  );
  // The dialog's header shows this thread's saves, edits, reads, and follow-up flags.
  const threadActivityKeys = [
    activityKey,
    insight?.activityKey,
    props.reads.activityKey,
    ...(props.thread?.messages ?? []).map((message) =>
      activityKeys.commentEdit(props.alias, message.id),
    ),
    props.thread && props.followUpReview
      ? activityKeys.followUps(reviewAlias(props.followUpReview))
      : undefined,
  ];

  // A retry sends the original request, but must clear the draft at its current location.
  const saved = useStableCallback((text: string, stayOpen: boolean) => {
    if (body !== text) return;
    setBody("");
    try {
      clearDraft(key);
    } catch {
      /* The durable save already succeeded. */
    }
    if (stayOpen) return;
    props.onClose();
    props.selection.onSubmitted?.();
  });

  /** Failed saves/publications keep the Biff thread and draft available; Activity offers Retry. */
  function act(action: "save" | "publish" | "ask") {
    const thread = props.readThread;
    const text = body;
    const submissionId = submissionFor(key, text);
    backgroundWrite({
      id: activityKey,
      activityKey,
      label:
        action === "publish"
          ? `Publish local thread · ${props.selection.line.path}:${props.selection.line.line}`
          : `${action === "ask" || insight ? "Ask AI" : "Save local comment"} · ${props.selection.line.path}:${props.selection.line.line}`,
      send: async () => {
        setBusy(true);
        try {
          if (action === "publish") await props.publication?.onPublish();
          else {
            if (action === "ask") {
              if (!props.onAsk) throw new Error("Open the PR's full diff to ask AI.");
              await props.onAsk(text, submissionId, () => composer.current?.value === text);
            } else await props.onSave(text, submissionId);
            // A failed reply marks nothing read; a saved one marks the displayed messages read.
            // Marking them read is a separate save, so retrying it can't post the reply twice.
            if (thread) props.reads.markRead(thread);
            saved(text, Boolean(insight) || action === "ask");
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
    <div className="comment-composer" data-reply={Boolean(props.thread)}>
      <textarea
        rows={props.selection.docked ? 1 : undefined}
        ref={composer}
        placeholder={
          insight
            ? props.thread
              ? "Ask a follow-up…"
              : "Ask about this code…"
            : props.thread
              ? "Write a reply…"
              : "Write a comment…"
        }
        aria-label={insight ? "AI question" : props.thread ? "Thread reply" : "Inline comment"}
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
    </div>
  );
  const send = (
    <>
      {props.onAsk && !insight && (
        <button
          className="ask-ai"
          disabled={busy || props.outdated || !body.trim()}
          onClick={() => act("ask")}
        >
          Ask AI
        </button>
      )}
      <button
        className="primary"
        disabled={
          busy || running || props.locating || !body.trim() || (!props.thread && props.outdated)
        }
        onClick={() => act(insight && !props.thread ? "ask" : "save")}
      >
        {insight
          ? "Ask AI"
          : props.selection.docked && props.followUpReview && "workingCopy" in props.followUpReview
            ? "Send"
            : "Save locally"}
      </button>
    </>
  );
  return (
    <CommentFrame
      selection={props.selection}
      label={insight ? "AI conversation" : "Local comment thread"}
      busy={busy}
      composer={composer}
      activityKeys={threadActivityKeys}
      onClose={props.onClose}
    >
      <CommentHeader
        line={props.selection.line}
        embedded={props.selection.embedded}
        docked={props.selection.docked}
        reviewWide={props.selection.reviewWide}
        outdated={props.outdated}
        moved={props.readThread?.moved}
        hasMessages={Boolean(props.thread?.messages.length)}
        busy={busy}
        activityKeys={threadActivityKeys}
        onClose={props.onClose}
        status={
          props.thread ? (
            <ThreadPublication thread={props.thread} />
          ) : (
            <CommentBadge type={insight ? "ai" : "local"} />
          )
        }
      />
      <div className="comment-body">
        {insight && props.thread && props.outdated && (
          <p className="comment-outdated">
            {props.thread.attachment?.matched === false
              ? "Biff couldn’t match the original lines. Claude will use the latest PR with the original excerpt below for context."
              : "The PR changed. Refresh the diff to see the latest code."}
          </p>
        )}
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
            <Fragment key={message.id}>
              {mixed && (
                <CommentBadge
                  type={message.published ? "github" : "local"}
                  url={message.published?.url}
                />
              )}
              <EditableComment
                activityKey={activityKeys.commentEdit(props.alias, message.id)}
                own={!insight && isReaderMessage(message, props.viewer)}
                hideImages={Boolean(insight)}
                body={message.body}
                locked={busy}
                onEdit={(body) => props.onEdit(message.id, body)}
                onDelete={() => props.onDelete(message.id)}
              />
              {insight && !props.outdated && props.thread && message.author === "agent" && (
                <InsightDraft
                  pr={insight.pr}
                  thread={props.thread}
                  message={message}
                  onClose={props.onClose}
                />
              )}
            </Fragment>
          ))}
        </CommentMessages>
        {insight && props.thread?.run && (
          <InsightActions run={props.thread.run} control={insight.control} />
        )}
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
              {props.thread.resolved ? "Reopen thread" : insight ? "Dismiss" : "Resolve thread"}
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
  if (props.thread.kind === "insight")
    return <CommentBadge type="ai" flavor={props.thread.insightKind} />;
  const { firstPublished, pending } = publicationState(props.thread);
  return (
    <>
      {firstPublished && <CommentBadge type="github" url={firstPublished.published?.url} />}
      {pending > 0 && <CommentBadge type="local" />}
    </>
  );
}

/**
 * Show a durable Biff thread in the shared line-comment UI.
 *
 * Only messages from somebody other than the reader need reading.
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
    /** The reader's GitHub login; see `messageAuthor`. */
    viewer?: string;
  },
): LineThread {
  return {
    id: options.id,
    marker: biffMarker(entry, options.viewer),
    location: options.location,
    outdated: options.outdated,
    moved:
      entry.kind === "insight" &&
      !options.outdated &&
      Boolean(
        entry.attachment &&
        (entry.attachment.commitId !== entry.anchor.commitId ||
          entry.attachment.baseCommitId !== entry.anchor.baseCommitId),
      ),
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
      user: { login: messageAuthor(message, options.viewer, entry.kind) },
      avatarLogin: message.author === "user" ? (message.login ?? options.viewer) : undefined,
      html_url: message.published?.url ?? "",
    })),
  };
}

/**
 * Publication can change the audience of a Biff thread while individual replies stay local.
 *
 * Only private questions have a run. A local note keeps its Local marker when a coding agent replies.
 */
function biffMarker(thread: ReviewThread, viewer: string | undefined): ThreadMarker {
  if (thread.kind === "insight") {
    const flavor = thread.insightKind ?? "question";
    const name = { question: "AI", tldr: "AI summary", issue: "AI issue" }[flavor];
    const run = thread.run;
    if (!run) return { type: "ai", flavor, label: name };
    const status = {
      queued: "Queued",
      preparing: "Preparing",
      running: "Thinking",
      completed: "Answered",
      failed: "Failed",
      interrupted: "Interrupted",
      cancelled: "Cancelled",
    }[run.status];
    return { type: "ai", flavor, label: `${name} · ${status}`, busy: runActive(run) };
  }
  const { firstPublished, pending } = publicationState(thread);
  if (!firstPublished) return { type: "local", label: "Local" };
  // Until GitHub returns the published comment, only the reader's login is available.
  const login = firstPublished.login ?? viewer;
  const author = login ? `@${login}` : "GitHub";
  return { type: "github", label: pending ? `${author} · Local reply` : author };
}

/** Find the first published message and count the messages that are still local. */
function publicationState(thread: ReviewThread | undefined) {
  const messages = thread?.messages ?? [];
  return {
    firstPublished: messages.find((message) => message.published),
    pending: messages.filter((message) => !message.published).length,
  };
}

/**
 * Name the reader "You", use other reviewers' logins, and distinguish Claude from a local agent.
 *
 * The import saves each GitHub reply with its author's login. It also gives the reader's own
 * published messages the reader's login, so only `viewer` tells the two apart. Without a viewer,
 * such as in a working copy's review, every message that isn't the agent's counts as the reader's.
 */
export function messageAuthor(
  message: ReviewMessage,
  viewer: string | undefined,
  kind?: ReviewThread["kind"],
): string {
  if (message.author === "agent") return kind === "insight" ? "Claude" : "Agent";
  return otherLogin(message, viewer) ?? "You";
}

/** The reader's own messages need no read receipt. */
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
