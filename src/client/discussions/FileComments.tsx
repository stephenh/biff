import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CommentSelection, LineThread } from "./lineComments";
import type { CodeLocation } from "../navigation/navigation";
import { useActivity } from "../resources/activity";
import { ModalActivityContext, ModalBusyContext, ModalHeader } from "../ui/ModalHeader";
import { commentShortcuts, messageShortcuts } from "../app/shortcutDefinitions";
import { EmbeddedThreadActions } from "./CommentFrame";
import { CommentAuthor } from "./CommentAuthor";
import { ThreadLabel } from "./ThreadLabel";
import { MovedTag } from "./CommentHeader";
import { isTyping } from "../app/shortcuts";
import { Markdown } from "../ui/Markdown";
import type { Shortcut } from "../app/shortcuts";

interface CommentFile {
  name: string;
  prevName?: string;
}
interface FileCommentGroup {
  path: string;
  threads: LineThread[];
}

/**
 * Default to the selected file's discussion, with an option to browse the entire review.
 *
 * The list stays mounted while a thread is open so Back preserves its scroll position and selection.
 */
export function FileComments(props: {
  files: CommentFile[];
  path: string;
  threads: LineThread[];
  /** Activity keys of the work this dialog starts, such as resolving or publishing a thread. */
  activityKeys?: readonly (string | undefined)[];
  threadContent?: ReactNode;
  activeThreadId?: string;
  returnFocus?: HTMLElement | null;
  reviewOnly?: boolean;
  unreadOnly?: boolean;
  loading?: boolean;
  error?: string;
  /** The Activity key for loading the comments; `loading` and `error` report its state. */
  activityKey?: string;
  context?: ReactNode;
  onRetry?(): void;
  onNewComment?(): void;
  onRead?(thread: LineThread): void;
  onComplete?(thread: LineThread): void;
  onGoToCode?(line: CodeLocation): void;
  onReply(selection: CommentSelection): void;
  onResolve?(thread: LineThread, resolved: boolean): void;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [reviewWide, setReviewWide] = useState(Boolean(props.reviewOnly));
  const [unreadOnly, setUnreadOnly] = useState(Boolean(props.unreadOnly));
  const [selected, setSelected] = useState<string>();
  const [visited, setVisited] = useState<Set<string>>(() => new Set());
  const [threadBusy, setThreadBusy] = useState(false);
  const [threadActivityKeys, setThreadActivityKeys] = useState<readonly string[]>([]);
  const loadActivityKey = useActivity({
    activityKey: props.activityKey,
    label: "Load review comments",
    loading: props.loading,
    error: props.error,
    retry: props.onRetry,
  });
  const allGroups = groupFileComments(props.files, props.path, props.threads);
  const fileThreadCount = allGroups
    .filter((group) => group.path === props.path)
    .flatMap((group) => group.threads)
    .filter((thread) => !thread.resolved).length;
  const reviewThreadCount = props.threads.filter((thread) => !thread.resolved).length;
  const scopedGroups = allGroups.filter((group) =>
    reviewWide ? group.threads.length > 0 : group.path === props.path,
  );
  const scopedThreads = scopedGroups.flatMap((group) => group.threads);
  const commentCount = scopedThreads.filter((thread) => thread.kind).length;
  const inlineThreadCount = scopedThreads.filter((thread) => !thread.kind).length;
  const unreadCount = scopedThreads.filter((thread) => (thread.unreadCount ?? 0) > 0).length;
  // Keep visited threads in place: removing a read row on focus can move the next click's target.
  const groups = scopedGroups
    .map((group) => ({
      ...group,
      threads: group.threads.filter(
        (thread) => !unreadOnly || (thread.unreadCount ?? 0) > 0 || visited.has(thread.id),
      ),
    }))
    .filter((group) => !unreadOnly || group.threads.length > 0);
  const threads = groups.flatMap((group) => group.threads);
  const unresolvedCount = scopedThreads.filter(
    (thread) => (!thread.kind || thread.kind === "general") && !thread.resolved,
  ).length;
  const inThread = Boolean(props.threadContent);
  const selectedId = inThread ? (props.activeThreadId ?? selected) : selected;
  const active = Math.max(
    0,
    threads.findIndex((thread) => thread.id === selectedId),
  );
  const thread = inThread
    ? props.threads.find((thread) => thread.id === props.activeThreadId)
    : threads[active];
  const activeId = thread?.id;
  const codeLocation: CodeLocation | undefined =
    thread &&
    !thread.kind &&
    props.files.some(
      (file) => file.name === thread.location.path || file.prevName === thread.location.path,
    )
      ? { ...thread.location, approximate: thread.outdated }
      : undefined;
  const canGoToCode = Boolean(props.onGoToCode && codeLocation);

  useEffect(() => {
    if (inThread && props.activeThreadId) {
      const id = props.activeThreadId;
      setSelected(id);
      setVisited((current) => (current.has(id) ? current : new Set([...current, id])));
    }
  }, [inThread, props.activeThreadId]);

  useEffect(() => {
    const element = dialog.current!;
    const previous = props.returnFocus ?? document.activeElement;
    const row = previous instanceof Element ? previous.closest(".pr-card") : null;
    element.showModal();
    return () => {
      element.close();
      const target =
        previous instanceof HTMLElement && previous.isConnected && previous.getClientRects().length
          ? previous
          : row?.querySelector<HTMLElement>(".card-title");
      target?.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    if (inThread) return;
    const button = dialog.current?.querySelector<HTMLButtonElement>(
      `[data-comment-index="${active}"]`,
    );
    // An empty scope removes the focused thread. Keep focus inside the dialog
    // so the next h/l keypress still reaches its keyboard handler. The header's
    // Activity popover has its own hidden close button, which cannot take focus.
    const scope = dialog.current?.querySelector<HTMLElement>(
      '.file-comments-scope [aria-pressed="true"]',
    );
    const close = [...(dialog.current?.querySelectorAll<HTMLElement>(".modal-close") ?? [])].find(
      (entry) => !entry.closest("[popover]"),
    );
    const target = button ?? scope ?? close;
    target?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: "nearest" });
  }, [active, activeId, inThread, reviewWide]);

  /**
   * Resolve or reopen a thread at once.
   *
   * The owner saves it in the background, and the reader can move on or undo meanwhile.
   */
  function resolveThread(target: LineThread | undefined, resolved: boolean) {
    if (
      !target ||
      !props.onResolve ||
      target.resolved === resolved ||
      !(resolved ? target.canResolve : target.canReopen)
    )
      return;
    if (resolved) {
      // Keep the row selected in unread-only lists while acknowledging the displayed comments.
      setVisited((current) => new Set([...current, target.id]));
      if (!inThread) {
        // Collapsing removes the Resolve button. Move focus first so navigation stays in the dialog.
        const index = threads.findIndex((thread) => thread.id === target.id);
        dialog.current
          ?.querySelector<HTMLButtonElement>(`[data-comment-index="${index}"]`)
          ?.focus({ preventScroll: true });
      }
    }
    props.onResolve(target, resolved);
  }

  /** Bind each action to its own thread, regardless of keyboard selection. */
  function resolutionAction(target: LineThread) {
    if (!props.onResolve || target.resolved === undefined) return null;
    return (
      <button
        title={
          target.kind === "general" ? "Personal Biff state; does not change GitHub" : undefined
        }
        disabled={!(target.resolved ? target.canReopen : target.canResolve)}
        onClick={() => resolveThread(target, !target.resolved)}
      >
        {target.kind === "general"
          ? target.resolved
            ? "Reopen comment"
            : "Resolve comment"
          : target.resolved
            ? "Unresolve thread"
            : "Resolve thread"}
      </button>
    );
  }

  /** Return to the list ready for the next thread, without dismissing the comments browser. */
  function submitted(target: LineThread) {
    const index = threads.findIndex((thread) => thread.id === target.id);
    setSelected(threads[Math.min(threads.length - 1, index + 1)]?.id ?? target.id);
  }

  /** Open a thread inside this dialog; replying selects the next thread in the list. */
  function openThread(target: LineThread) {
    props.onReply({
      line: target.location,
      threadId: target.id,
      embedded: true,
      reviewWide,
      onSubmitted: () => submitted(target),
    });
  }

  return (
    <dialog
      ref={dialog}
      className="file-comments"
      data-comment-overlay
      aria-label={reviewWide ? "Review comments" : "File comments"}
      onCancel={(event) => {
        event.preventDefault();
        if (!inThread) props.onClose();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget || inThread) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        )
          props.onClose();
      }}
      onKeyDown={(event) => {
        const editing = isTyping(event.nativeEvent);
        if (
          event.defaultPrevented ||
          editing ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.nativeEvent.isComposing
        )
          return;
        if (event.key === "g" && canGoToCode) {
          event.preventDefault();
          if (!event.repeat) props.onGoToCode?.(codeLocation!);
          return;
        }
        if (event.key === "r" || (inThread && event.key === "u")) {
          event.preventDefault();
          if (!event.repeat) resolveThread(thread, event.key === "r");
          return;
        }
        if (inThread) return;
        if (event.key === " " && props.onRead && thread) {
          // Leave native controls alone; Space completes only the focused thread row.
          if (!(event.target instanceof Element) || !event.target.closest(".file-comment-thread"))
            return;
          event.preventDefault();
          if (event.repeat) return;
          setVisited((current) => new Set([...current, thread.id]));
          if (thread.id.startsWith("comment-") && props.onComplete) props.onComplete(thread);
          else props.onRead(thread);
          setSelected(threads[Math.min(threads.length - 1, active + 1)]?.id);
          return;
        }
        if (!props.reviewOnly && ["h", "l", "ArrowLeft", "ArrowRight"].includes(event.key)) {
          event.preventDefault();
          setReviewWide(event.key === "l" || event.key === "ArrowRight");
        } else if (["j", "k", "ArrowDown", "ArrowUp"].includes(event.key)) {
          event.preventDefault();
          const next = Math.max(
            0,
            Math.min(
              threads.length - 1,
              active + (event.key === "j" || event.key === "ArrowDown" ? 1 : -1),
            ),
          );
          if (threads[next]) setSelected(threads[next].id);
        }
      }}
    >
      <ModalHeader
        title={reviewWide ? "Review comments" : "File comments"}
        closeLabel={reviewWide ? "Close review comments" : "Close file comments"}
        closeDisabled={threadBusy}
        actions={inThread && thread?.moved && <MovedTag />}
        activityKeys={[...(props.activityKeys ?? []), loadActivityKey, ...threadActivityKeys]}
        onClose={props.onClose}
        shortcuts={fileCommentShortcuts({
          inThread,
          reviewOnly: Boolean(props.reviewOnly),
          reviewWide,
          canRead: Boolean(props.onRead),
          canGoToCode,
          canResolve: Boolean(props.onResolve),
          busy: threadBusy,
          thread,
        })}
      />
      <div className="file-comments-tools">
        {props.context && <div className="file-comments-context">{props.context}</div>}
        {!inThread && !props.reviewOnly && (
          <div className="file-comments-scope" role="group" aria-label="Comment scope">
            <button
              aria-pressed={!reviewWide}
              onClick={() => setReviewWide(false)}
              title={`${props.path} (h / ←)`}
            >
              This file ({fileThreadCount})
            </button>
            <button
              aria-pressed={reviewWide}
              onClick={() => setReviewWide(true)}
              title="Entire review (l / →)"
            >
              Entire review ({reviewThreadCount})
            </button>
          </div>
        )}
        {!inThread && (
          <label>
            <input
              type="checkbox"
              checked={unreadOnly}
              onChange={(event) => {
                setUnreadOnly(event.target.checked);
                setSelected(undefined);
                setVisited(new Set());
              }}
            />{" "}
            Unread ({unreadCount})
          </label>
        )}
        {!inThread && props.onNewComment && (
          <button onClick={props.onNewComment}>New PR comment</button>
        )}
        <span className="file-comments-count">
          {commentCount > 0 && `${commentCount} ${commentCount === 1 ? "comment" : "comments"}`}
          {commentCount > 0 && inlineThreadCount > 0 && " · "}
          {(inlineThreadCount > 0 || commentCount === 0) &&
            `${inlineThreadCount} ${inlineThreadCount === 1 ? "thread" : "threads"}`}{" "}
          · {unresolvedCount} unresolved
        </span>
        {canGoToCode && (
          <button onClick={() => props.onGoToCode?.(codeLocation!)}>Go to code</button>
        )}
      </div>
      <div className="file-comments-body" hidden={inThread}>
        {props.loading && (
          <p className="muted" aria-busy="true">
            Loading comments…
          </p>
        )}
        {!props.loading && !props.error && !groups.length && (
          <p className="muted">{unreadOnly ? "All caught up." : "No comments in this review."}</p>
        )}
        {groups.map((group) => (
          <section
            key={`${group.path}:${group.threads[0]?.outdated ? "orphaned" : "current"}`}
            aria-label={group.path}
            className="file-comment-group"
          >
            {!group.threads.length && <p className="muted">No comments on this file.</p>}
            {group.threads.map((thread) => {
              const index = threads.indexOf(thread);
              return (
                <FileCommentCard
                  key={thread.id}
                  thread={thread}
                  index={index}
                  selected={index === active}
                  resolution={resolutionAction(thread)}
                  onFocus={() => setSelected(thread.id)}
                  onOpen={() => openThread(thread)}
                />
              );
            })}
          </section>
        ))}
      </div>
      <ModalBusyContext value={setThreadBusy}>
        <ModalActivityContext value={setThreadActivityKeys}>
          <EmbeddedThreadActions
            value={
              thread?.resolved !== undefined && props.onResolve ? (
                <div className="file-comment-detail-actions">{resolutionAction(thread)}</div>
              ) : null
            }
          >
            {props.threadContent}
          </EmbeddedThreadActions>
        </ModalActivityContext>
      </ModalBusyContext>
    </dialog>
  );
}

/** Preview one thread in the list, with its resolution and Open actions. */
function FileCommentCard(props: {
  thread: LineThread;
  /** The thread's position in the visible list, which keyboard focus targets. */
  index: number;
  selected: boolean;
  resolution: ReactNode;
  onFocus(): void;
  onOpen(): void;
}) {
  const thread = props.thread;
  return (
    <article className="file-comment-card" onFocus={props.onFocus}>
      <button
        className="file-comment-thread"
        data-resolved={thread.resolved ? "" : undefined}
        data-comment-index={props.index}
        data-selected={props.selected ? "" : undefined}
        onClick={props.onOpen}
      >
        {(thread.kind !== "general" || Boolean(thread.unreadCount) || thread.resolved) && (
          <span className="file-comment-location">
            {thread.kind ? (
              thread.kind === "review" ? (
                "Review summary"
              ) : null
            ) : (
              <>
                <span className="file-comment-path">
                  {thread.location.path}:L{thread.location.line}
                  {thread.location.side === "LEFT" ? " · old" : ""}
                </span>
                <span className={thread.outdated ? "comment-outdated" : "muted"}>
                  {thread.outdated ? "Outdated" : "Current"}
                </span>
              </>
            )}
            {thread.marker.type !== "github" && <ThreadLabel marker={thread.marker} />}
            {thread.marker.type === "ai" && <span>Biff only</span>}
            {Boolean(thread.unreadCount) && <span className="comment-outdated">Unread</span>}
            {thread.resolved && <span className="file-comment-resolved">✓ Resolved</span>}
          </span>
        )}
        {thread.resolved ? (
          <span className="file-comment-collapsed">
            {thread.comments[0] && <CommentAuthor comment={thread.comments[0]} />}
            <span className="file-comment-collapsed-body">{thread.comments[0]?.body}</span>
            <span className="muted">
              {thread.comments.length} {thread.comments.length === 1 ? "comment" : "comments"}
            </span>
          </span>
        ) : (
          <>
            {thread.comments[0] && (
              <CommentPreview
                comment={thread.comments[0]}
                hideImages={thread.marker.type === "ai"}
              />
            )}
            {thread.comments.length > 1 && (
              <span className="file-comment-replies">
                {thread.comments.slice(1).map((comment) => (
                  <CommentPreview
                    key={comment.id}
                    comment={comment}
                    hideImages={thread.marker.type === "ai"}
                    localReply={thread.marker.type === "github" && !comment.html_url}
                  />
                ))}
              </span>
            )}
          </>
        )}
      </button>
      {!thread.resolved && (
        <div className="file-comment-open">
          <span>
            {!thread.kind &&
              (thread.comments.length > 1
                ? `${thread.comments.length - 1} ${thread.comments.length === 2 ? "reply" : "replies"}`
                : "No replies yet")}
          </span>
          <div className="file-comment-actions">
            {props.resolution}
            <button onClick={props.onOpen}>
              {thread.kind ? "Open comment →" : "Open thread →"}
            </button>
          </div>
        </div>
      )}
    </article>
  );
}

/** Give replies their own author marker while keeping them visibly attached to the root. */
function CommentPreview(props: {
  comment: LineThread["comments"][number];
  localReply?: boolean;
  hideImages?: boolean;
}) {
  return (
    <span className="file-comment-message">
      <CommentAuthor comment={props.comment} />
      <Markdown body={props.comment.body} hideImages={props.hideImages} preview />
      {props.localReply && <span className="muted">Local</span>}
    </span>
  );
}

/**
 * Group threads by file, with a renamed file's old and new paths in one group, and the selected
 * file first. Files missing from the current diff still get groups, after the current ones.
 */
export function groupFileComments(
  files: CommentFile[],
  path: string,
  threads: LineThread[],
): FileCommentGroup[] {
  const groups = new Map<string, LineThread[]>([[path, []]]);
  for (const thread of threads) {
    const file = files.find(
      (file) => file.name === thread.location.path || file.prevName === thread.location.path,
    );
    const key = file?.name ?? thread.location.path;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push({ ...thread, outdated: thread.kind ? false : thread.outdated || !file });
  }

  const order = [
    ...new Set([
      path,
      ...threads.filter((thread) => thread.kind).map((thread) => thread.location.path),
      ...files.map((file) => file.name),
      ...groups.keys(),
    ]),
  ];
  const ordered = [...groups]
    .sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
    .map((entry) => ({
      path: entry[0],
      threads: entry[1].sort((a, b) => a.location.line - b.location.line),
    }));
  const sections = ordered.flatMap((group) => {
    if (!group.threads.length) return [group];
    const current = group.threads.filter((thread) => !thread.outdated);
    const orphaned = group.threads.filter((thread) => thread.outdated);
    return [
      ...(current.length ? [{ path: group.path, threads: current }] : []),
      ...(orphaned.length ? [{ path: group.path, threads: orphaned }] : []),
    ];
  });
  return sections.sort(
    (a, b) => Number(Boolean(a.threads[0]?.outdated)) - Number(Boolean(b.threads[0]?.outdated)),
  );
}

/**
 * List the shortcuts that work in the comments dialog right now, for its help disclosure.
 *
 * The list view moves between threads and scopes; an open thread moves between its messages.
 * r and u only appear when the focused thread can change that way, and Escape is hidden while a
 * save holds the dialog open.
 */
export function fileCommentShortcuts(state: {
  inThread: boolean;
  reviewOnly: boolean;
  reviewWide: boolean;
  canRead: boolean;
  canGoToCode: boolean;
  canResolve: boolean;
  busy: boolean;
  thread?: LineThread;
}): Shortcut[] {
  const thread = state.thread;
  return [
    ...(!state.inThread
      ? commentShortcuts.filter(
          (shortcut) => !state.reviewOnly || !["h", "l"].includes(shortcut.keys),
        )
      : messageShortcuts),
    ...(!state.inThread && state.canRead
      ? [{ keys: "Space", description: "Mark read, resolve own GitHub thread, and advance" }]
      : []),
    ...(state.canGoToCode ? [{ keys: "g", description: "Go to code" }] : []),
    ...(state.canResolve && thread?.canResolve && !thread.resolved
      ? [
          {
            keys: "r",
            description: thread.kind === "general" ? "Resolve comment in Biff" : "Resolve thread",
          },
        ]
      : []),
    ...(state.inThread && state.canResolve && thread?.canReopen && thread.resolved
      ? [
          {
            keys: "u",
            description: thread.kind === "general" ? "Reopen comment in Biff" : "Unresolve thread",
          },
        ]
      : []),
    ...(!state.busy
      ? [
          {
            keys: "Escape",
            description: state.inThread
              ? `Back to ${state.reviewWide ? "review" : "file"} comments`
              : "Close",
          },
        ]
      : []),
  ];
}
