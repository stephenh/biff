import type { ReactElement } from "react";
import type { Shortcut } from "../app/shortcuts";
import type { CommentSelection, LineThread } from "./lineComments";

/** The button that resolves an unresolved thread, or reopens a resolved one. */
export function ResolutionButton(props: {
  thread: LineThread;
  /**
   * True while a reply saves or publishes, which disables the button. Undefined in the comments
   * list, where the reader can't reply.
   */
  busy?: boolean;
  onResolve(resolved: boolean): void;
}): ReactElement | null {
  const thread = props.thread;
  // Some threads can't be resolved, such as a review summary or a pending comment.
  if (thread.resolved === undefined) return null;
  return (
    <button
      className="thread-resolution"
      title={thread.kind === "general" ? "Personal Biff state; does not change GitHub" : undefined}
      disabled={props.busy || !canSetResolved(thread, !thread.resolved)}
      onClick={() => props.onResolve(!thread.resolved)}
    >
      {resolutionLabel(thread)}
    </button>
  );
}

/**
 * List the key that resolves or reopens this thread, for a dialog's help.
 *
 * The list is empty when the reader may not make that change.
 */
export function resolutionShortcuts(thread: LineThread): Shortcut[] {
  if (!canSetResolved(thread, !thread.resolved)) return [];
  const label = resolutionLabel(thread);
  return [
    {
      keys: thread.resolved ? "u" : "R",
      description: thread.kind === "general" ? `${label} in Biff` : label,
    },
  ];
}

/**
 * Whether the reader may resolve the thread, or reopen it when `resolved` is false.
 *
 * It is false when the thread is already in that state.
 */
export function canSetResolved(thread: LineThread, resolved: boolean): boolean {
  return thread.resolved === !resolved && Boolean(resolved ? thread.canResolve : thread.canReopen);
}

/** Resolve or reopen the thread in a dialog, and close the thread if it is now resolved. */
export function resolveOpenThread(
  thread: LineThread,
  resolved: boolean,
  dialog: {
    selection: CommentSelection;
    onResolve(thread: LineThread, resolved: boolean): void;
    onClose(): void;
  },
): void {
  dialog.onResolve(thread, resolved);
  // Resolving finishes the thread, so close it without waiting for the save. A reopened thread
  // stays open so that the reader can reply.
  if (!resolved) return;
  dialog.onClose();
  dialog.selection.onSubmitted?.();
}

/** Name what the button does next, such as "Resolve thread" for an unresolved thread. */
function resolutionLabel(thread: LineThread): string {
  const noun = thread.kind === "general" ? "comment" : "thread";
  if (thread.resolved) return `Reopen ${noun}`;
  return thread.marker.type === "ai" ? "Dismiss" : `Resolve ${noun}`;
}
