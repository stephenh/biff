import { useEffect, useMemo, useRef } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { GitHubComment } from "../../shared/discussions/githubComments";
import type { PendingComment } from "../../shared/discussions/pendingReview";
import type { ReviewLine, ReviewThread } from "../../shared/discussions/discussion";
import { lineLocation } from "../navigation/navigation";
import { prepareCommentAnchor } from "./commentOverlayStyle";
import { captureLineAnchor } from "../viewer/lineAnchor";
import { rowLineIndex } from "../viewer/diffViewport";
import markerStyles from "./lineComments.css?inline";

export interface ThreadMarker {
  type: "github" | "local" | "draft" | "ai";
  label: string;
  busy?: boolean;
  flavor?: ReviewThread["insightKind"];
}

export interface LineThread {
  id: string;
  marker: ThreadMarker;
  /** Non-inline conversations have no source coordinate or GitHub resolution control. */
  kind?: "general" | "review";
  location: ReviewLine;
  /** The `comparisonKey` of the diff where Biff last placed the thread, if Biff placed it. */
  comparison?: string;
  comments: (GitHubComment & { readKey?: string; own?: boolean; avatarLogin?: string })[];
  pendingComment?: PendingComment;
  readKeys?: string[];
  unreadCount?: number;
  unreadKeys?: string[];
  outdated?: boolean;
  /** A private AI conversation followed its code to a newer comparison. */
  moved?: boolean;
  needsReanchoring?: boolean;
  resolved?: boolean;
  canResolve?: boolean;
  canReopen?: boolean;
}
export interface CommentSelection {
  line: ReviewLine;
  threadId?: string;
  /** A gutter shared by several roots asks the viewer to choose before opening a thread. */
  threadIds?: string[];
  /** Prefills a new comment unless the reader already has an unsent draft on the line. */
  initialBody?: string;
  anchor?: {
    top: number;
    bottom: number;
    row?: HTMLElement;
    viewport?: HTMLElement;
    above?: boolean;
  };
  /** File comments owns the dialog when navigating into a thread from its list. */
  embedded?: boolean;
  /** The mobile reader keeps the composer below the diff instead of opening a dialog. */
  docked?: boolean;
  reviewWide?: boolean;
  /** The reader opened the thread to reply, so focus the reply box instead of a message. */
  replying?: boolean;
  /**
   * Called when a reply or a resolution closes the thread, so that the comments browser can select
   * the next one.
   */
  onSubmitted?: () => void;
}

/**
 * Keep threads on their lines in the open diff after someone pushes to the PR.
 *
 * `comparison` is the open diff's `comparisonKey`. A thread stays outdated if it never had a line in
 * the open diff.
 */
export function useHeldThreads(threads: LineThread[], comparison: string): LineThread[] {
  const shown = useRef({ comparison, places: new Map<string, LineThread>() });

  // After a push, the server moves each thread to its line in the newest diff. That line number can
  // point at different code in the open diff, so Biff marks the thread outdated. The viewer hides
  // outdated threads, so the thread would disappear and the code below it would jump up.
  // Keep each thread on the line where the reader last saw it.
  // I.e. a push moves the code on line 1 to line 2. The thread stays on line 1 until the reader
  // loads the new diff.
  const held = useMemo(() => {
    // When the open diff changes, such as after an agent edits its working copy, forget the old
    // lines. The same line number can point at different code in the new diff.
    const places = shown.current.comparison === comparison ? shown.current.places : undefined;
    return threads.map((thread) => {
      // Biff can also fail to match a thread in the open diff itself. The reader has to choose that
      // thread's line, so leave it outdated.
      // I.e. the reader moves a thread to line 8, and the save fails. Line 8 must not keep it.
      const pushed = thread.outdated && thread.comparison !== comparison;
      const place = pushed ? places?.get(thread.id) : undefined;
      return place ? holdThread(thread, place) : thread;
    });
  }, [threads, comparison]);

  // Remember where each thread shows, for the next push. An outdated thread has no line to remember.
  // Read `held` rather than `threads`, so a thread also keeps its line through a second push.
  useEffect(() => {
    const current = held.filter((thread) => !thread.outdated);
    shown.current = { comparison, places: new Map(current.map((thread) => [thread.id, thread])) };
  }, [held, comparison]);
  return held;
}

/** Show the newest text and replies of `thread` where the reader last saw it, at `place`. */
function holdThread(thread: LineThread, place: LineThread): LineThread {
  return {
    ...thread,
    location: place.location,
    moved: place.moved,
    outdated: false,
    needsReanchoring: false,
    // The reader can still edit or post a pending comment from the open diff. The server finds the
    // comment's line in the newest diff when it posts, and rejects the post if the code is gone.
    ...(thread.pendingComment && {
      pendingComment: { ...thread.pendingComment, needsReanchoring: false },
    }),
  };
}

/** Identify a diff by its base and head commits, to tell whether two line numbers can be compared. */
export function comparisonKey(place: { commitId?: string; baseCommitId?: string }): string {
  return `${place.baseCommitId ?? ""}:${place.commitId ?? ""}`;
}

/**
 * Place a count beside each commented line and a preview for every open thread below it.
 *
 * Pierre owns separate code and gutter subgrids. Shared row coordinates keep counts attached
 * to the same file line after context expansion and renderer updates.
 */
export function syncLineComments(
  container: HTMLElement,
  file: FileDiffMetadata,
  threads: LineThread[],
  open?: (selection: CommentSelection) => void,
) {
  const root = container.shadowRoot;
  if (!root || !open) return;
  const restoreAnchor = captureLineAnchor(root);
  if (!root.querySelector("[data-biff-comment-style]")) {
    const style = document.createElement("style");
    style.dataset.biffCommentStyle = "";
    style.textContent = markerStyles;
    root.append(style);
  }

  const gutters = new Map(
    Array.from(root.querySelectorAll<HTMLElement>("[data-gutter] > [data-line-index]")).map(
      (gutter) => [gutter.dataset.lineIndex, gutter],
    ),
  );
  for (const row of root.querySelectorAll<HTMLElement>("[data-content] > [data-line]")) {
    const index = rowLineIndex(row);
    const location = lineLocation(file, index);
    const gutter = gutters.get(row.dataset.lineIndex);
    if (!location || !gutter) continue;
    const oldLocation = lineLocation(file, index, "LEFT");
    const matches = threads.filter(
      (thread) =>
        sameLine(thread.location, location) ||
        (oldLocation && sameLine(thread.location, oldLocation)),
    );
    const unresolved = matches.filter((thread) => !thread.resolved);
    let button = gutter.querySelector<HTMLButtonElement>("[data-biff-comments]");
    if (matches.length || row.hasAttribute("data-biff-comment-row")) {
      syncPreviews(row, gutter, unresolved, open);
    }
    if (!matches.length) {
      button?.remove();
      continue;
    }

    // Reuse the button so refreshes and read acknowledgements preserve keyboard focus.
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.dataset.biffComments = "";
      gutter.append(button);
    }
    syncBadge(button, matches, location.line);
    button.onclick = (event) => {
      event.stopPropagation();
      if (matches.length > 1) {
        const bounds = row.getBoundingClientRect();
        open({
          line: matches[0].location,
          threadIds: matches.map((thread) => thread.id),
          anchor: {
            top: bounds.top,
            bottom: bounds.bottom,
            row,
            viewport: container.closest<HTMLElement>(".viewport") ?? undefined,
          },
        });
        return;
      }
      const thread = matches[0];
      open({ line: thread.location, threadId: thread.id, anchor: prepareCommentAnchor(row) });
    };
  }
  restoreAnchor?.();
}

/**
 * A single badge counts unread messages, or all messages once read. A shared badge counts threads.
 *
 * When several kinds share a line, the chooser and individual previews identify each one.
 */
function syncBadge(button: HTMLButtonElement, matches: LineThread[], line: number) {
  const first = matches[0].marker;
  const mixed = matches.some((thread) => thread.marker.type !== first.type);
  const unread = matches.reduce((count, thread) => count + (thread.unreadCount ?? 0), 0);
  const total = matches.reduce((count, thread) => count + thread.comments.length, 0);
  const shared = matches.length > 1;
  const count = shared ? matches.length : unread || total;
  // A chevron distinguishes a thread chooser from a conversation with several messages.
  button.textContent = count > 99 ? "99+" : shared ? `${count}▾` : String(count);
  button.dataset.threadType = mixed ? "mixed" : first.type;
  button.dataset.flavor = first.flavor ?? "";
  button.toggleAttribute("data-busy", !mixed && matches.some((thread) => thread.marker.busy));
  button.toggleAttribute("data-unread", unread > 0);
  button.toggleAttribute(
    "data-unresolved",
    matches.some((thread) => !thread.resolved),
  );
  button.title = `${shared ? `Choose from ${matches.length} threads · ` : ""}${unread ? `${unread} unread · ` : ""}${total} ${total === 1 ? "comment" : "comments"}`;
  button.setAttribute(
    "aria-label",
    shared
      ? `${count} threads on line ${line}`
      : `${count} ${unread ? "unread " : ""}${count === 1 ? "comment" : "comments"} on line ${line}`,
  );
  const descriptions = matches.map((thread) =>
    thread.resolved ? `${thread.marker.label} · Resolved` : thread.marker.label,
  );
  button.setAttribute("aria-description", descriptions.join(", "));
}

/**
 * Each preview opens one thread directly. Keep its button across refreshes to preserve focus.
 *
 * CSS draws the label and excerpt from attributes so neither enters copied code or search results.
 * Both subgrids reserve the same number of rows, even when a thread is resolved mid-review.
 */
function syncPreviews(
  row: HTMLElement,
  gutter: HTMLElement,
  threads: LineThread[],
  open: (selection: CommentSelection) => void,
) {
  for (const cell of [row, gutter]) {
    cell.toggleAttribute("data-biff-comment-row", threads.length > 0);
    if (threads.length) cell.style.setProperty("--biff-preview-count", String(threads.length));
    else cell.style.removeProperty("--biff-preview-count");
  }
  const previous = new Map(
    Array.from(row.querySelectorAll<HTMLButtonElement>("[data-biff-comment-preview]")).map(
      (button) => [button.dataset.threadId, button],
    ),
  );
  // Remove closed threads first so the next button keeps focus as it moves up.
  for (const [id, button] of previous) {
    if (!threads.some((thread) => thread.id === id)) button.remove();
  }
  // Reopening a thread can put its preview before an existing button. Keep Tab in visual order.
  let next = row.querySelector("[data-biff-comment-preview]");
  for (const [index, thread] of threads.entries()) {
    let preview = previous.get(thread.id);
    if (!preview) {
      preview = document.createElement("button");
      preview.type = "button";
      preview.dataset.threadId = thread.id;
      preview.append(document.createElement("span"));
    }
    if (preview === next) next = preview.nextElementSibling;
    else row.insertBefore(preview, next);
    const marker = thread.marker;
    // CSS truncates the visible text. Cap the excerpt at 320 characters so screen readers
    // announce a preview even when the comment runs to several paragraphs.
    const body = thread.comments[0]?.body.trim().replace(/\s+/g, " ") || "Comment";
    const excerpt = body.length > 320 ? `${body.slice(0, 320)}…` : body;
    // Count from the bottom: the last of three previews sits at 0, the first at 2.
    preview.style.setProperty("--biff-preview-offset", String(threads.length - index - 1));
    preview.dataset.threadType = marker.type;
    preview.dataset.flavor = marker.flavor ?? "";
    // The preview shows the thread's first comment, so a new reply only makes that text bolder. Name
    // the replier, so the reader can tell what changed.
    const replier = unreadReplier(thread);
    const label = replier ? `${marker.label} · ${replier} replied` : marker.label;
    preview.firstElementChild!.setAttribute("data-label", label);
    preview.dataset.biffCommentPreview = excerpt;
    preview.toggleAttribute("data-unread", Boolean(thread.unreadCount));
    preview.toggleAttribute("data-busy", Boolean(marker.busy));
    preview.title = `${label}: ${excerpt}`;
    preview.setAttribute(
      "aria-label",
      `Open comments on line ${thread.location.line}: ${preview.title}`,
    );
    preview.onclick = (event) => {
      event.stopPropagation();
      open({ line: thread.location, threadId: thread.id, anchor: prepareCommentAnchor(row) });
    };
  }
}

/** The author of the thread's newest unread reply, or undefined when the reader has read them all. */
function unreadReplier(thread: LineThread): string | undefined {
  const unread = thread.comments
    .slice(1)
    .filter((comment) => thread.unreadKeys?.includes(comment.readKey ?? `github:${comment.id}`));
  return unread.at(-1)?.user.login;
}

/** Compare GitHub file coordinates without confusing old and new sides. */
function sameLine(left: ReviewLine, right: ReviewLine): boolean {
  return left.path === right.path && left.line === right.line && left.side === right.side;
}
