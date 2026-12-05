import type { Discussion, ReviewThread } from "../shared/discussion";
import type { Storage } from "./storage";
import {
  hasSubmittedMessage,
  markRead,
  newMessage,
  nextSequence,
  readDiscussion,
  updateDiscussion,
  publishDiscussion,
  subscribeDiscussion,
} from "./discussionThreads";
import { requireReviewSnapshot, reviewIdentity } from "./reviewStore";
import { createHash } from "node:crypto";
import { parsePatchFiles, type FileDiffLoadedFiles } from "@pierre/diffs";
import { findByMarker, publicationMarker, type GitHub } from "./github";
import type { Workspaces } from "./workspaces";
import { anchorComment, commentHunks } from "../shared/commentHunks";
import { parsePrAlias } from "../shared/reviewAlias";

/** Where a discussion lives: a PR, or a local review in one registered working copy. */
export type DiscussionSource =
  | { alias: string; repo: string; number: string }
  | { alias: string; workspace: string };

/** A new local thread on lines of one side of a reviewed file, recorded against the comparison the reader saw. */
export interface NewThread {
  path: string;
  line: number;
  endLine?: number;
  side: "LEFT" | "RIGHT";
  commitId: string;
  baseCommitId?: string;
  body: string;
  /** Makes a retry after a lost response return the saved thread instead of creating another. */
  submissionId?: string;
}

/**
 * Start a local thread. It stays in Biff until it is published.
 *
 * Anchors include both source versions, so a changed PR base cannot silently move a comment.
 */
export async function createThread(
  storage: Storage,
  workspaces: Workspaces,
  github: GitHub,
  source: DiscussionSource,
  input: NewThread,
): Promise<Discussion> {
  const { path, side, line, commitId } = input;
  // Recognize a retry before checking the anchor: the PR may have moved on since the first attempt saved it.
  if (input.submissionId !== undefined) {
    const saved = await readDiscussion(storage, source.alias);
    if (hasSubmittedMessage(saved.threads, input.submissionId)) return saved;
  }
  if ("repo" in source && input.baseCommitId === undefined)
    throw new Error("Invalid comment text or anchor");
  const baseCommitId = input.baseCommitId;
  await requireReviewSnapshot(storage, source.alias, commitId);
  const endLine = commentEndLine(line, input.endLine);

  // Read the exact file versions the reader commented on, from the working copy or from GitHub.
  let contents: FileDiffLoadedFiles;
  let hunk: ReviewThread["hunk"];
  if ("workspace" in source)
    contents = await workspaces.contents(source.workspace, commitId, path, baseCommitId);
  else {
    const review = await github.review(source.repo, source.number, "all");
    if (review.pr.head.sha !== commitId || review.pr.base.sha !== baseCommitId)
      throw new Error("The PR changed. Refresh before saving this comment.");
    hunk = anchorComment(
      await commentHunks(review.patch),
      { path, side, line, body: "" },
      endLine,
    ).anchor;
    const file = parsePatchFiles(review.patch)
      .flatMap((patch) => patch.files)
      .find((entry) => entry.name === path);
    if (!file) throw new Error("File is not in this PR diff");
    contents = await github.contents(
      source.repo,
      commitId,
      baseCommitId,
      path,
      file.prevName ?? path,
      false,
    );
  }

  const thread: ReviewThread = {
    id: crypto.randomUUID(),
    resolved: false,
    humanSequence: 1,
    anchor: {
      path,
      side,
      line,
      endLine,
      commitId,
      baseCommitId,
      oldPath: contents.oldFile.name,
      fileHash: fileHash(contents),
      excerpt: commentExcerpt(contents, side, line, endLine),
    },
    messages: [newMessage("user", input.body, 1, input.submissionId)],
    ...(hunk ? { hunk } : {}),
  };
  return updateDiscussion(storage, source.alias, (discussion) => {
    // Two copies of one submission can both pass the check above; the second finds the first here.
    if (!hasSubmittedMessage(discussion.threads, input.submissionId))
      discussion.threads.push(thread);
  });
}

/** Publish a local thread's unsent messages to the PR this review is linked to. */
export async function publishLocalThread(
  storage: Storage,
  github: GitHub,
  alias: string,
  threadId: string,
): Promise<Discussion> {
  const identity = await reviewIdentity(storage, alias);
  if (identity.pr) {
    const { repo, number } = parsePrAlias(identity.pr);
    await github.threadSync.refresh(repo, number);
  }
  return publishDiscussion(storage, alias, threadId, (thread, pr) =>
    publishThread(thread, pr, github),
  );
}

/** Add the reader's reply to a local thread, which reopens it. A retried `submissionId` adds nothing. */
export function replyToThread(
  storage: Storage,
  alias: string,
  threadId: string,
  body: string,
  submissionId?: string,
): Promise<Discussion> {
  return updateThread(storage, alias, threadId, (thread, discussion) => {
    if (hasSubmittedMessage(discussion.threads, submissionId, threadId)) return;
    const message = newMessage("user", body, nextSequence(thread), submissionId);
    thread.messages.push(message);
    thread.humanSequence = message.sequence;
    thread.resolved = false;
  });
}

/** Edit a message, or delete it when `body` is undefined; published messages change on GitHub too. */
export function changeThreadMessage(
  storage: Storage,
  github: GitHub,
  alias: string,
  threadId: string,
  messageId: string,
  body: string | undefined,
): Promise<Discussion> {
  return updateThread(storage, alias, threadId, async (thread, discussion) => {
    await changeDiscussionMessage(discussion.threads, thread.id, messageId, body, github);
  });
}

/** Resolve or reopen a local thread; `keys` are the messages the reader saw, which become read. */
export function resolveLocalThread(
  storage: Storage,
  github: GitHub,
  alias: string,
  threadId: string,
  resolved: boolean,
  keys: string[] | undefined,
): Promise<Discussion> {
  return updateThread(storage, alias, threadId, async (thread, discussion) => {
    await resolveDiscussionThread(discussion, thread, { resolved, author: "user", keys }, github);
  });
}

/** Apply ownership and publication rules before changing a local or published message. */
export async function changeDiscussionMessage(
  threads: ReviewThread[],
  threadId: string,
  messageId: string,
  body: string | undefined,
  github?: Pick<GitHub, "changeComment">,
): Promise<ReviewThread> {
  const thread = threads.find((entry) => entry.id === threadId);
  if (!thread) throw new Error("Comment thread not found");
  const message = thread.messages.find((entry) => entry.id === messageId);
  if (!message) throw new Error("Comment not found");
  if (message.author !== "user") throw new Error("You can only change your own comments.");
  if (thread.messages.some((entry) => entry.publicationPending))
    throw new Error("Finish the pending publication before changing this thread.");

  // Keep the local message intact unless GitHub acknowledges the published edit or deletion.
  if (message.published) {
    if (!github) throw new Error("GitHub is required to change a published comment");
    const { repo, number } = parsePrAlias(message.published.pr);
    await github.changeComment(repo, number, message.published.id, "inline", body);
  }
  changeMessage(threads, thread, messageId, body);
  return thread;
}

/** Delete empty threads along with their last message; other replies keep their anchors. */
export function changeMessage(
  threads: ReviewThread[],
  thread: ReviewThread,
  messageId: string,
  body?: string,
): void {
  const message = thread.messages.find((entry) => entry.id === messageId);
  if (!message) throw new Error("Comment not found");
  if (body === undefined) {
    thread.messages = thread.messages.filter((entry) => entry.id !== messageId);
    if (!thread.messages.length) threads.splice(threads.indexOf(thread), 1);
  } else {
    message.body = body;
    message.sequence = nextSequence(thread);
    if (message.author === "user") thread.humanSequence = message.sequence;
  }
}

interface Resolution {
  resolved: boolean;
  author: "user" | "agent";
  /** The read keys of the messages the reader saw, which procedures validate with `ReadKeys`. */
  keys?: string[];
}

/**
 * Resolve the same local/published thread regardless of which UI or agent route received the action.
 *
 * GitHub must acknowledge published changes before local state advances. Agent actions never read human messages.
 */
export async function resolveDiscussionThread(
  discussion: Pick<Discussion, "commentReads">,
  thread: ReviewThread,
  action: Resolution,
  github?: Pick<GitHub, "reviewThreads" | "resolveThread">,
) {
  const keys =
    action.author === "user"
      ? receiptSnapshot(
          action.keys,
          thread.messages.map((message) => `local:${message.id}`),
        )
      : [];
  const published = thread.messages.find((message) => message.published)?.published;
  if (published) {
    if (!github) throw new Error("GitHub is required to resolve a published thread");
    const { repo, number } = parsePrAlias(published.pr);
    const remote = (await github.reviewThreads(repo, number)).find(
      (entry) => entry.comments.nodes[0]?.databaseId === published.id,
    );
    if (!remote) throw new Error("Published thread not found on GitHub");
    await github.resolveThread(repo, number, remote.id, action.resolved);
  }

  thread.resolved = action.resolved;
  if (action.author === "user" && action.resolved) markRead(discussion, keys);
}

/**
 * Limit acknowledgement to the displayed message snapshot; late replies stay unread.
 *
 * A caller that sends no keys acknowledges every message available now. A displayed message may
 * have been deleted before the request arrived; its receipt is harmless.
 */
export function receiptSnapshot(keys: string[] | undefined, available: string[]): string[] {
  return keys === undefined ? available : [...new Set(keys)];
}

/** The last line of a new comment's range, which may span at most 500 lines. */
export function commentEndLine(line: number, endLine = line): number {
  if (endLine < line || endLine - line > 500) throw new Error("Invalid line range");
  return endLine;
}

/**
 * The commented lines with two lines of context, so a thread stays readable after its file changes.
 *
 * A file's final newline does not start another line. I.e. `"a\nb\n"` has two lines, so a comment on
 * line 3 is outside the file.
 */
export function commentExcerpt(
  contents: FileDiffLoadedFiles,
  side: "LEFT" | "RIGHT",
  line: number,
  endLine: number,
): string {
  // An added file has no old side, which reads as empty.
  const text = (side === "LEFT" ? contents.oldFile : contents.newFile)?.contents ?? "";
  const lines = text.split("\n");
  if (text.endsWith("\n") || !text) lines.pop();
  if (endLine > lines.length) throw new Error("Line outside reviewed file");
  return lines.slice(Math.max(0, line - 3), endLine + 2).join("\n");
}

/** Compare complete file versions, independent of abbreviated Git blob IDs or context width. */
export function fileHash(contents: FileDiffLoadedFiles): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        contents.oldFile?.contents ?? contents.newFile.contents,
        contents.newFile.contents,
      ]),
    )
    .digest("hex");
}

/**
 * Yield the discussion now and after every change, so tabs see agent replies without reloading.
 *
 * It subscribes before the first read, so a comment posted while connecting cannot be missed.
 * Changes that arrive during a read collapse into one later snapshot, never an older one.
 */
export async function* discussionUpdates(
  storage: Storage,
  alias: string,
  signal: AbortSignal | undefined,
): AsyncGenerator<Discussion> {
  let changed = Promise.withResolvers<void>();
  let stale = true;
  const unsubscribe = subscribeDiscussion(storage, () => {
    stale = true;
    changed.resolve();
  });
  const stopped = new Promise<void>((resolve) =>
    signal?.addEventListener("abort", () => resolve(), { once: true }),
  );
  try {
    while (!signal?.aborted) {
      if (!stale) await Promise.race([changed.promise, stopped]);
      if (signal?.aborted) return;
      stale = false;
      changed = Promise.withResolvers();
      yield await readDiscussion(storage, alias);
    }
  } finally {
    unsubscribe();
  }
}

/** Change one existing thread inside the discussion's write queue. */
function updateThread(
  storage: Storage,
  alias: string,
  threadId: string,
  change: (thread: ReviewThread, discussion: Discussion) => void | Promise<void>,
): Promise<Discussion> {
  return updateDiscussion(storage, alias, async (discussion) => {
    const thread = discussion.threads.find((entry) => entry.id === threadId);
    if (!thread) throw new Error("Comment thread not found");
    await change(thread, discussion);
  });
}

/**
 * Publish only unsent messages, retaining a per-message receipt for honest mixed thread status.
 *
 * Stable hidden markers recover a successful GitHub write whose response or local save was lost.
 * They also prevent a retry after partial publication from duplicating earlier messages.
 */
async function publishThread(thread: ReviewThread, pr: string, github: GitHub): Promise<void> {
  const { repo, number } = parsePrAlias(pr);
  const existing = await github.inlineComments(repo, number);
  let root = thread.messages[0].published?.id;
  for (const message of thread.messages) {
    if (message.published) continue;
    const marker = publicationMarker(thread.id, message.id);
    let posted = findByMarker(existing, marker);
    if (!posted) {
      const body = `${message.author === "agent" ? "**Agent:**\n\n" : ""}${message.body}\n\n${marker}`;
      if (root) posted = await github.comment(repo, number, body, root);
      else {
        const current = await github.pullRequest(repo, number);
        if (current.state !== "open") rejectPublication(thread, "The PR is closed.");
        const attachment = thread.attachment?.matched ? thread.attachment : undefined;
        if (
          current.head.sha !== (attachment?.commitId ?? thread.anchor.commitId) ||
          (attachment && current.base.sha !== attachment.baseCommitId)
        )
          rejectPublication(
            thread,
            "This comment needs re-anchoring. It is still saved in Biff; choose its location on the current PR before publishing.",
          );
        const contents = await github.contents(
          repo,
          current.head.sha,
          current.base.sha,
          thread.anchor.path,
          thread.anchor.oldPath ?? thread.anchor.path,
          false,
        );
        if (!attachment && fileHash(contents) !== thread.anchor.fileHash)
          rejectPublication(
            thread,
            "The PR's file diff differs from this comment's snapshot. Keep this comment local and review the current diff.",
          );
        const anchor = attachment ?? thread.anchor;
        posted = await github.inlineComment(repo, number, anchor.commitId, {
          path: anchor.path,
          side: anchor.side,
          line: anchor.endLine,
          ...(anchor.endLine > anchor.line
            ? { start_line: anchor.line, start_side: anchor.side }
            : {}),
          body,
        });
      }
    }
    if (!posted || !Number.isSafeInteger(posted.id) || !posted.html_url)
      throw new Error(
        "GitHub did not return a comment receipt. Retry to recover its publication status.",
      );
    root ??= posted.id;
    message.published = {
      pr,
      id: posted.id,
      url: posted.html_url,
      publishedAt: new Date().toISOString(),
    };
    delete message.publicationPending;
  }
}

/** A failed preflight made no external write, so these remaining messages are definitely local. */
function rejectPublication(thread: ReviewThread, reason: string): never {
  for (const message of thread.messages) if (!message.published) delete message.publicationPending;
  throw new Error(reason);
}
