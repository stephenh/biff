import type { Discussion, ReviewThread } from "../../shared/reviews/reviewThreads";
import type { Storage } from "../database/storage";
import {
  editVersion,
  humanChange,
  markRead,
  readDiscussion,
  updateDiscussion,
  subscribeDiscussion,
  type StoredDiscussion,
} from "./reviewThreads";
import { hasSubmittedMessage, newMessage } from "./reviewMessages";
import { requireReviewSnapshot, findOrCreateReview } from "./reviews";
import { readSnapshot } from "../agentSessions/reviewSnapshots";
import { StaleWorkingTree } from "../workingCopies/gitWorkingCopyProvider";
import { createHash } from "node:crypto";
import type { FileDiffLoadedFiles } from "@pierre/diffs";
import { findByMarker, publicationMarker } from "../github/publicationMarkers";
import type { Services } from "../daemon/services";
import { anchorComment, commentHunks } from "../../shared/reviews/commentHunks";
import { parsePrAlias } from "../../shared/reviews/reviewAliases";

/** Where a discussion lives: a PR, or a local review in one registered working copy. */
export type DiscussionSource =
  | { alias: string; repo: string; number: number }
  | { alias: string; workingCopy: string };

export type ThreadSources = Pick<Services, "storage" | "github" | "threadSync" | "workingCopies">;

/** A new Biff thread on lines of one side of a reviewed file, recorded against the comparison the reader saw. */
export interface NewThread {
  path: string;
  line: number;
  endLine?: number;
  side: "LEFT" | "RIGHT";
  commitId: string;
  baseCommitId?: string;
  /** Agent sessions retain the patch even after a live Git file changes. */
  snapshotId?: string;
  body: string;
  /** Makes a retry after a lost response return the saved thread instead of creating another. */
  submissionId?: string;
}

/** Start a local comment and wake attached agents only for a new submission. */
export async function createThread(
  services: ThreadSources,
  source: DiscussionSource,
  input: NewThread,
): Promise<Discussion> {
  const prepared = await prepareThread(services, source, input, "biff");
  if ("saved" in prepared) return prepared.saved;
  return updateDiscussion(services.storage, source.alias, (discussion) => {
    const thread = prepared.append(discussion);
    if (thread) humanChange(discussion, thread);
  });
}

/**
 * Find a previous submission or anchor a new thread before entering the discussion's write queue.
 *
 * For a local comment, the caller records the reader's change so attached agents wake.
 * For a private question, it saves the first AI run in the same write as the thread.
 * The anchor records the head and base commits of the reader's diff, so `ThreadSync` can find the
 * commented code again after either one changes.
 */
export async function prepareThread(
  services: ThreadSources,
  source: DiscussionSource,
  input: NewThread,
  kind: "biff" | "insight",
): Promise<
  { saved: Discussion } | { append(discussion: StoredDiscussion): ReviewThread | undefined }
> {
  const storage = services.storage;
  const { path, side, line, commitId, baseCommitId } = input;
  // Recognize a retry before reading any files. The first attempt may have saved the thread, and the
  // retry must return that thread even if a read would now fail.
  // I.e. the agent edited the working copy's file after the first attempt.
  if (input.submissionId !== undefined) {
    const saved = await readDiscussion(storage, source.alias);
    if (hasSubmittedMessage(saved.threads, input.submissionId, kind)) return { saved };
  }
  await requireReviewSnapshot(storage, source.alias, commitId);
  const endLine = commentEndLine(line, input.endLine);

  // Read the exact file versions the reader commented on, from the working copy or from GitHub.
  let contents: FileDiffLoadedFiles | undefined;
  let hunk: ReviewThread["hunk"];
  if ("workingCopy" in source) {
    if (input.snapshotId) {
      const snapshot = readSnapshot(storage.db, input.snapshotId);
      if (
        snapshot.workingCopy.id !== source.workingCopy ||
        snapshot.selected.commit_id !== commitId ||
        snapshot.base?.commit_id !== baseCommitId
      )
        throw new Error("The saved patch belongs to another comparison.");
      hunk = anchorComment(await commentHunks(snapshot.patch), input, endLine).anchor;
    }
    try {
      contents = await services.workingCopies.contents(
        source.workingCopy,
        commitId,
        path,
        baseCommitId,
      );
    } catch (error) {
      // Git can't read the old file. The saved patch must contain every selected line.
      if (!(error instanceof StaleWorkingTree) || !hunk) throw error;
    }
  } else {
    // A local review can leave out its base. A PR comment needs one to ask GitHub for the diff.
    if (baseCommitId === undefined) throw new Error("Invalid comment text or anchor");
    // Read the diff between the two commits in the reader's tab, not the PR's newest diff. The author
    // can push while the reader writes, and then the same line number can hold different code.
    // I.e. the reader comments on line 1, and a push moves that code to line 2.
    // The next `ThreadSync` refresh looks for the code in the newest diff and moves the thread.
    // Don't compare the base with the PR's current one, because a push to the base branch moves it.
    const diff = await services.threadSync.hunks(
      source.repo,
      source.number,
      baseCommitId,
      commitId,
    );
    hunk = anchorComment(diff, { path, side, line, body: "" }, endLine).anchor;
    const file = diff.files.find((entry) => entry.name === path);
    if (!file) throw new Error("File is not in this PR diff");
    const github = services.github;
    const { before } = await github.comparison(source.repo, commitId, baseCommitId, false);
    contents = await github.contents(source.repo, commitId, before, path, file.prevName ?? path);
  }

  const anchor: ReviewThread["anchor"] = {
    path,
    side,
    line,
    endLine,
    commitId,
    baseCommitId,
    ...(contents
      ? {
          oldPath: contents.oldFile?.name ?? path,
          fileHash: fileHash(contents),
          excerpt: commentExcerpt(contents, side, line, endLine),
        }
      : { excerpt: hunk!.text.replace(/\n$/, "") }),
  };
  return { append };

  /** Append to the latest discussion to preserve edits made while Biff read the files. */
  function append(discussion: StoredDiscussion): ReviewThread | undefined {
    // Two copies of one submission can both pass the check above; the second finds the first here.
    if (hasSubmittedMessage(discussion.threads, input.submissionId, kind)) return;
    const thread: ReviewThread = {
      id: crypto.randomUUID(),
      kind,
      resolved: false,
      humanChangeVersion: 0,
      anchor,
      messages: [newMessage("user", input.body, editVersion(discussion), input.submissionId)],
      ...(hunk ? { hunk } : {}),
    };
    discussion.threads.push(thread);
    return thread;
  }
}

/**
 * Publish a Biff thread's unsent messages to the PR this review is linked to.
 *
 * It posts the messages, then saves their receipts in one thread change. If any write fails,
 * nothing is saved; a retry finds what GitHub already accepted by its markers.
 */
export async function publishBiffThread(
  services: Services,
  alias: string,
  threadId: string,
): Promise<Discussion> {
  const storage = services.storage;
  // Move the thread's attachment to the PR's current comparison first, so it can be published there.
  const identity = await findOrCreateReview(storage, alias);
  if (identity.pr) {
    const { repo, number } = parsePrAlias(identity.pr);
    await services.threadSync.refresh(repo, number);
  }
  return changeThreadOnGitHub(storage, alias, threadId, async (sent, discussion) => {
    if (sent.kind !== "biff") throw new Error("Only Biff threads can be published.");
    if (!discussion.identity?.pr)
      throw new Error("Open the matching PR in Biff before publishing.");
    await publishThread(sent, discussion.identity.pr, services);
    return (thread) => {
      // Save each receipt on the message GitHub received. A reply added meanwhile isn't in
      // `sent`, so it stays local. The thread queue makes an edit wait for this publish, so
      // the text normally still matches. The text check makes sure a message never claims a
      // receipt for words GitHub didn't receive. When the reader deleted the thread meanwhile,
      // there is nothing to save, and the next import shows GitHub's copy.
      for (const message of thread?.messages ?? []) {
        const posted = sent.messages.find((entry) => entry.id === message.id);
        if (!message.published && posted?.published && posted.body === message.body)
          message.published = posted.published;
      }
      return undefined;
    };
  });
}

/**
 * Add a reply to a Biff thread, which reopens it. A retried `submissionId` adds nothing.
 *
 * The reader's replies wake attached agents; an agent's replies don't.
 */
export function replyToThread(
  storage: Storage,
  alias: string,
  threadId: string,
  body: string,
  submissionId?: string,
  author: "user" | "agent" = "user",
): Promise<Discussion> {
  return updateThread(storage, alias, threadId, (thread, discussion) => {
    if (thread.kind !== "biff") throw new Error("Only Biff threads accept local replies.");
    if (hasSubmittedMessage(discussion.threads, submissionId, thread)) return;
    thread.messages.push(newMessage(author, body, editVersion(discussion), submissionId));
    if (author === "user") humanChange(discussion, thread);
    thread.resolved = false;
  });
}

/**
 * Edit one of the reader's messages, or delete it when `body` is undefined.
 *
 * A published message changes on GitHub first, and the local message stays intact unless GitHub
 * acknowledges the edit or deletion.
 */
export function editOrDeleteMessage(
  services: Services,
  alias: string,
  threadId: string,
  messageId: string,
  body: string | undefined,
): Promise<Discussion> {
  return changeThreadOnGitHub(services.storage, alias, threadId, async (saved) => {
    if (saved.kind === "insight") throw new Error("AI conversations cannot be edited.");
    const message = saved.messages.find((entry) => entry.id === messageId);
    if (!message) throw new Error("Comment not found");
    if (message.author !== "user") throw new Error("You can only change your own comments.");
    if (message.published) {
      const { repo, number } = parsePrAlias(message.published.pr);
      await services.publication.editOrDeleteComment(
        repo,
        number,
        message.published.id,
        "inline",
        body,
      );
    }
    return (thread, discussion) => {
      // For a published message, Publication already saved GitHub's edit or deletion. A deletion
      // can remove the thread's last message, and then the thread is gone too.
      if (thread?.messages.some((entry) => entry.id === messageId))
        editOrDeleteInDiscussion(discussion, thread, messageId, body);
      // Either way it is the reader's change, so attached agents wake.
      else humanChange(discussion, thread);
      return undefined;
    };
  });
}

/**
 * Edit or delete one of the reader's messages inside an `updateDiscussion` edit; deleting a thread's last message deletes the thread.
 *
 * Either way it is the reader's change, so attached agents wake even when the thread is gone.
 */
export function editOrDeleteInDiscussion(
  discussion: StoredDiscussion,
  thread: ReviewThread,
  messageId: string,
  body?: string,
): void {
  const message = thread.messages.find((entry) => entry.id === messageId);
  if (!message) throw new Error("Comment not found");
  if (body === undefined) {
    thread.messages = thread.messages.filter((entry) => entry.id !== messageId);
    if (!thread.messages.length) discussion.threads.splice(discussion.threads.indexOf(thread), 1);
  } else {
    message.body = body;
    message.sequence = editVersion(discussion);
  }
  humanChange(discussion, thread);
}

/**
 * Resolve or reopen a Biff thread, whichever view or agent asks; a published thread changes on GitHub first.
 *
 * When the reader resolves, `keys` are the messages they saw, which become read. Dismissing an
 * AI thread never wakes the author's coding agent. A reply that arrived later isn't in `keys`, so it stays
 * unread. An agent's resolution sends no keys, reads nothing and wakes nobody.
 */
export function resolveBiffThread(
  services: Services,
  alias: string,
  threadId: string,
  resolved: boolean,
  keys: string[],
  author: "user" | "agent" = "user",
): Promise<Discussion> {
  return changeThreadOnGitHub(services.storage, alias, threadId, async (saved) => {
    if (author === "agent" && saved.kind !== "biff")
      throw new Error("Only Biff threads accept agent feedback.");
    const published = saved.messages.find((message) => message.published)?.published;
    if (published) {
      const { repo, number } = parsePrAlias(published.pr);
      const remote = (await services.github.reviewThreads(repo, number)).find(
        (entry) => entry.comments.nodes[0]?.databaseId === published.id,
      );
      if (!remote) throw new Error("Published thread not found on GitHub");
      await services.publication.resolveThread(repo, number, remote.id, resolved);
    }

    return (thread, discussion) => {
      // A thread deleted meanwhile has nothing left to resolve.
      if (!thread) return undefined;
      thread.resolved = resolved;
      if (author === "agent") return undefined;
      humanChange(discussion, thread);
      // A displayed message may have been deleted before the request arrived; its receipt is harmless.
      if (resolved) markRead(discussion, keys);
      return undefined;
    };
  });
}

/** The last line of a new comment's range, which may span at most 500 lines. */
function commentEndLine(line: number, endLine = line): number {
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
  change: (thread: ReviewThread, discussion: StoredDiscussion) => undefined,
): Promise<Discussion> {
  return updateDiscussion(storage, alias, (discussion) => {
    const thread = discussion.threads.find((entry) => entry.id === threadId);
    if (!thread) throw new Error("Comment thread not found");
    return change(thread, discussion);
  });
}

/**
 * Change one thread on GitHub first, then save GitHub's answer in the review queue.
 *
 * `remote` gets a copy of the saved thread, calls GitHub, and returns the change to save.
 * That change gets undefined when the thread was deleted while GitHub answered. GitHub calls
 * run outside the review queue, so one slow request doesn't hold up every review's writes.
 * The `thread:<id>` queue still runs one GitHub change per thread at a time. I.e. two tabs
 * publishing a thread post it once, and an edit made while a thread is publishing waits,
 * then edits the comment GitHub posted.
 */
function changeThreadOnGitHub(
  storage: Storage,
  alias: string,
  threadId: string,
  remote: (
    thread: ReviewThread,
    discussion: Awaited<ReturnType<typeof readDiscussion>>,
  ) => Promise<(thread: ReviewThread | undefined, discussion: StoredDiscussion) => undefined>,
): Promise<Discussion> {
  return storage.serialize(`thread:${threadId}`, async () => {
    const discussion = await readDiscussion(storage, alias);
    const thread = discussion.threads.find((entry) => entry.id === threadId);
    if (!thread) throw new Error("Comment thread not found");
    const change = await remote(structuredClone(thread), discussion);
    return updateDiscussion(storage, alias, (current) =>
      change(
        current.threads.find((entry) => entry.id === threadId),
        current,
      ),
    );
  });
}

/**
 * Post a thread's unsent messages to GitHub, and set `published` on each one GitHub accepted.
 *
 * Each message is marked published on its own, so a thread can show some messages sent and some
 * not. Before posting, it looks for the message's hidden marker on GitHub. That finds a comment
 * GitHub accepted when its answer, or Biff's save, was lost, so a retry doesn't post it twice. A
 * comment counts only if its text matches too, so a message edited since then is posted again.
 */
async function publishThread(thread: ReviewThread, pr: string, services: Services): Promise<void> {
  const { repo, number } = parsePrAlias(pr);
  const existing = await services.github.inlineComments(repo, number);
  let root = thread.messages[0].published?.id;
  for (const message of thread.messages) {
    if (message.published) continue;
    const marker = publicationMarker(thread.id, message.id);
    const text = `${message.author === "agent" ? "**Agent:**\n\n" : ""}${message.body}`;
    let posted = findByMarker(existing, marker, text);
    if (!posted) {
      const body = `${text}\n\n${marker}`;
      if (root) posted = await services.publication.comment(repo, number, body, root);
      else {
        const current = await services.github.pullRequest(repo, number);
        if (current.state !== "open") throw new Error("The PR is closed.");
        const attachment = thread.attachment?.matched ? thread.attachment : undefined;
        if (
          current.head.sha !== (attachment?.commitId ?? thread.anchor.commitId) ||
          (attachment && current.base.sha !== attachment.baseCommitId)
        )
          throw new Error(
            "This comment needs re-anchoring. It is still saved in Biff; choose its location on the current PR before publishing.",
          );
        const comparison = await services.github.comparison(
          repo,
          current.head.sha,
          current.base.sha,
          false,
        );
        const contents = await services.github.contents(
          repo,
          current.head.sha,
          comparison.before,
          thread.anchor.path,
          thread.anchor.oldPath ?? thread.anchor.path,
        );
        if (!attachment && fileHash(contents) !== thread.anchor.fileHash)
          throw new Error(
            "The PR's file diff differs from this comment's snapshot. Keep this comment local and review the current diff.",
          );
        const anchor = attachment ?? thread.anchor;
        posted = await services.publication.inlineComment(repo, number, anchor.commitId, {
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
  }
}
