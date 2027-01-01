import { Children, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { LineThread } from "./lineComments";
import type { useReviewCommentReads } from "./useReviewCommentReads";
import { isTyping, type Shortcut } from "../app/shortcuts";
import { messageShortcuts } from "../app/shortcutDefinitions";
import { focusComposer } from "./CommentFrame";
import { canSetResolved, resolutionShortcuts } from "./ThreadResolution";
import { CommentAuthor } from "./CommentAuthor";

/**
 * A thread's messages, which the reader selects one at a time; opening the thread marks nothing
 * read.
 *
 * Selecting a message moves focus at once. The read receipts save in the background through
 * `useReviewCommentReads`, and keep saving after the reader closes the thread.
 *
 * Every open thread renders its messages here, so this also handles the thread's other keys.
 * `threadShortcuts` lists them for the dialog's help.
 */
export function CommentMessages(props: {
  thread?: LineThread;
  reads: ReturnType<typeof useReviewCommentReads>;
  /** The thread's reply box. Pressing `r` moves focus here. */
  composer: RefObject<HTMLTextAreaElement | null>;
  /**
   * True while a reply saves or publishes. The dialog stays open until that finishes, so `R` and
   * `u` do nothing.
   */
  busy: boolean;
  onResolve(resolved: boolean): void;
  children: ReactNode;
}) {
  const thread = props.reads.threads.find((entry) => entry.id === props.thread?.id) ?? props.thread;
  const messages = thread?.comments ?? [];
  const [selected, setSelected] = useState(() => {
    const initial =
      messages.find((message) => thread?.unreadKeys?.includes(messageKey(message))) ?? messages[0];
    return initial && messageKey(initial);
  });
  const container = useRef<HTMLDivElement>(null);
  const current = messages.some((message) => messageKey(message) === selected)
    ? selected
    : messages[0] && messageKey(messages[0]);

  /**
   * Select the message at `index` and focus it. If `read` is true, mark the current message read.
   *
   * Focus moves without waiting for the read receipt to save.
   */
  function select(index: number, read = false) {
    if (!thread || !messages.length) return;
    if (read && current) props.reads.markRead(thread, [current]);
    const next = Math.max(0, Math.min(messages.length - 1, index));
    setSelected(messageKey(messages[next]));
    const element =
      container.current?.querySelectorAll<HTMLElement>("[data-comment-message]")[next];
    element?.focus({ preventScroll: true });
    element?.scrollIntoView({ block: "nearest" });
  }

  useEffect(() => {
    // The header and reply actions are siblings of the messages, but share their reading scope.
    const scope =
      container.current?.closest<HTMLElement>('dialog, [role="dialog"], [data-modal-scope]') ??
      container.current;
    if (!scope || !messages.length) return;

    /** Handle the thread's keys from any non-typing control in its dialog. */
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        isTyping(event)
      )
        return;
      const eventScope =
        event.target instanceof Element
          ? event.target.closest('dialog, [role="dialog"], [data-modal-scope]')
          : null;
      if (eventScope && eventScope !== scope) return;
      if (
        event.key === " " &&
        event.target instanceof Element &&
        event.target.closest("button, a, input")
      )
        return;
      if (!["j", "k", " ", "r", "R", "u", "e"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      // Holding j or k keeps moving. Each other key acts once per press, so that holding Space
      // doesn't mark every message read.
      if (event.repeat && !["j", "k"].includes(event.key)) return;

      if (event.key === "r") {
        focusComposer(props.composer.current);
      } else if (event.key === "R" || event.key === "u") {
        const resolved = event.key === "R";
        if (thread && !props.busy && canSetResolved(thread, resolved)) props.onResolve(resolved);
      } else if (event.key === "e") {
        // Only the reader's own messages have an Edit button, and it is disabled during a save.
        container.current
          ?.querySelector<HTMLButtonElement>('[data-selected="true"] [data-edit-comment]')
          ?.click();
      } else if (event.key === "j" || event.key === "k" || event.key === " ") {
        select(
          messages.findIndex((message) => messageKey(message) === current) +
            (event.key === "k" ? -1 : 1),
          event.key === " ",
        );
      }
    }

    scope.addEventListener("keydown", onKeyDown);
    return () => scope.removeEventListener("keydown", onKeyDown);
  });

  return (
    <>
      <div ref={container} className="overlay-thread">
        {Children.toArray(props.children).map((child, index) => {
          const message = messages[index];
          if (!message) return child;
          const key = messageKey(message);
          const unread = Boolean(thread?.unreadKeys?.includes(key));
          return (
            <article
              key={key}
              data-comment-message
              data-selected={key === current ? "true" : undefined}
              tabIndex={key === current ? 0 : -1}
              className={`discussion-comment comment-message${unread ? " comment-message-unread" : ""}`}
              onFocus={() => setSelected(key)}
              onClick={(event) => {
                setSelected(key);
                if (
                  event.target instanceof Element &&
                  !event.target.closest("button, a, input, textarea, select, [contenteditable]")
                )
                  event.currentTarget.focus({ preventScroll: true });
              }}
            >
              <CommentAuthor comment={message} />
              <div>
                <div className="comment-message-actions">
                  {!message.own && (
                    <button
                      className="message-read"
                      aria-label={unread ? "Mark comment read" : "Comment read"}
                      aria-disabled={!unread}
                      title="Space: mark read and advance"
                      onKeyDown={(event) => {
                        if (event.key !== " " || event.ctrlKey || event.metaKey || event.altKey)
                          return;
                        event.preventDefault();
                        event.stopPropagation();
                        if (!event.repeat) select(index + 1, true);
                      }}
                      onClick={() => {
                        if (unread && thread) props.reads.markRead(thread, [key]);
                      }}
                    >
                      {unread ? "○ Unread" : "✓ Read"}
                    </button>
                  )}
                  {message.html_url && (
                    <a
                      href={message.html_url}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`Open ${message.user.login}'s comment on GitHub`}
                    >
                      ↗
                    </a>
                  )}
                </div>
                {child}
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}

/**
 * List the keys that work in an open thread, for the help of the dialog that shows it.
 *
 * A new comment or a pending review comment has only a composer, so it has none of these keys.
 */
export function threadShortcuts(thread: LineThread | undefined, busy: boolean): Shortcut[] {
  if (!thread || thread.pendingComment) return [];
  // Biff can't edit a question to the AI or a review summary, even when the reader wrote it.
  // The Edit button is also disabled while a reply saves.
  const editable =
    !busy &&
    thread.marker.type !== "ai" &&
    thread.kind !== "review" &&
    thread.comments.some((comment) => comment.own);
  return [
    ...messageShortcuts,
    { keys: "r", description: "Reply" },
    ...(editable ? [{ keys: "e", description: "Edit selected comment, if it is yours" }] : []),
    ...(busy ? [] : resolutionShortcuts(thread)),
  ];
}

/**
 * Identify a message for selection, focus, and its read receipt.
 *
 * A Biff message's `id` changes when the reader edits it, but its read key stays the same. With the
 * `id`, saving an edit would move the selection back to the first message.
 */
function messageKey(message: LineThread["comments"][number]): string {
  return message.readKey ?? `github:${message.id}`;
}
