import { useSyncExternalStore } from "react";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import type { ReviewLine } from "../../shared/discussions/discussion";
import type { PendingComment } from "../../shared/discussions/pendingReview";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { isJsonObject, readJson, writeJson } from "../resources/browserStorage";
import { pendingThreadId } from "./githubCommentThreads";

export interface DiscussionDraftEntry {
  body: string;
  /** The submission ID for a private question or a GitHub reply. */
  id: string;
  /** A line draft can go to GitHub or AI. Each destination needs its own submission ID. */
  postId?: string;
  /** Removing a pending comment must not move its unsent edit onto replacement code. */
  line?: ReviewLine & Pick<PendingComment, "id" | "commitId" | "baseCommitId" | "needsReanchoring">;
}
/** Early GitHub reply drafts stored only their text. */
type StoredEntry = Omit<DiscussionDraftEntry, "id"> & { id?: string };
interface DiscussionDraft {
  bodies: Record<string, DiscussionDraftEntry>;
  /** For a failed write, keep the ID this tab last saved so submission can clear that version. */
  failed: Map<string, string | undefined>;
}
const drafts = new Map<string, DiscussionDraft>();
const listeners = new Set<() => void>();

/**
 * Keep unsent PR comments in localStorage across reloads.
 *
 * Replies follow their GitHub thread. New line comments belong to one comparison because
 * a push can put unrelated code at the same line number.
 */
export function useDiscussionDrafts(pr: PullRequestRef, comparison?: string) {
  const alias = comparison ? `${reviewAlias(pr)}:${comparison}` : reviewAlias(pr);
  const draft = useSyncExternalStore(subscribe, () => readDraft(alias, comparison));

  /** Give each edit its own ID so retrying the same text after reload sends it only once. */
  function setComment(key: string, body: string, line?: DiscussionDraftEntry["line"]) {
    saveDraft(alias, key, {
      body,
      id: crypto.randomUUID(),
      postId: comparison ? crypto.randomUUID() : undefined,
      line,
    });
  }

  /** A delayed response belongs only to the draft that started the request. */
  function isCurrent(key: string) {
    return Boolean(draft.bodies[key] && drafts.get(alias)?.bodies[key] === draft.bodies[key]);
  }

  /** Leave any newer text at this line or thread intact. */
  function acknowledge(key: string) {
    if (isCurrent(key)) saveDraft(alias, key, undefined);
  }

  /** A failed post can still be retried while this version remains in the editor. */
  function submission(key: string) {
    const entry = draft.bodies[key];
    if (entry) return { postId: entry.postId, isCurrent: () => isCurrent(key) };
  }

  /** Saving a different draft does not repair a failed browser write on this line. */
  function error(key: string) {
    if (draft.failed.has(key))
      return "Draft retained in this tab, but browser storage failed. Avoid reloading before publishing.";
  }
  return { bodies: draft.bodies, setComment, submission, acknowledge, error };
}

/**
 * Clear drafts when Biff confirms their transfer or the reader replaces their preview.
 *
 * A save can finish after the diff unmounts. A newer edit on the same thread must survive,
 * so the comment ID and the wording must both match.
 */
export function retireReviewDrafts(alias: string, comments: PendingComment[]): void {
  // The inbox can publish a restored review before this tab has opened the diff.
  for (const comment of comments) {
    if (!comment.baseCommitId || !comment.commitId) continue;
    const comparison = `${comment.baseCommitId}:${comment.commitId}`;
    readDraft(`${alias}:${comparison}`, comparison);
  }
  for (const [comparison, draft] of drafts) {
    if (!comparison.startsWith(`${alias}:`)) continue;
    for (const [key, entry] of Object.entries(draft.bodies)) {
      if (inReview(comments, key, entry)) saveDraft(comparison, key, undefined);
    }
  }
}

/** A new line uses its publication ID. An edit belongs to the pending thread it opened. */
export function inReview(
  comments: PendingComment[],
  key: string,
  entry: DiscussionDraftEntry,
): boolean {
  return comments.some(
    (comment) =>
      comment.id &&
      comment.body === entry.body &&
      (comment.id === entry.postId || key === pendingThreadId(comment.id)),
  );
}

/** Subscribe independently of whichever modal is open. */
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Restore a stored draft once; subsequent consumers share its immutable snapshot.
 *
 * Older replies have no ID, and older line drafts have only a private question ID.
 * Save missing IDs before the first attempt so a reload can retry the same submission.
 */
function readDraft(alias: string, comparison?: string): DiscussionDraft {
  const existing = drafts.get(alias);
  if (existing) return existing;
  // Invalid stored drafts must not prevent reading the discussion.
  const storageKey = `biff:discussion:${alias}`;
  const stored = readJson(storageKey, isDraft);
  const bodies: DiscussionDraft["bodies"] = {};
  const legacy = new Map<string, string | undefined>();
  for (const [key, entry] of Object.entries(stored?.bodies ?? {})) {
    // A blank editor must not hide the saved pending comment on reload.
    if (!entry.body.trim()) continue;
    if (!entry.id || (comparison && !entry.postId)) legacy.set(key, entry.id);
    bodies[key] = {
      ...entry,
      id: entry.id ?? crypto.randomUUID(),
      postId: comparison ? (entry.postId ?? crypto.randomUUID()) : undefined,
    };
  }
  const draft: DiscussionDraft = { bodies, failed: new Map() };
  if (legacy.size && !writeJson(storageKey, { bodies })) draft.failed = legacy;
  drafts.set(alias, draft);
  return draft;
}

/**
 * Change only this draft so an edit in one tab preserves comments from another tab.
 *
 * Keep the tab's own entries in memory. A response in this tab can arrive while the
 * reader is typing in another tab, even on the same line.
 */
function saveDraft(alias: string, key: string, entry: DiscussionDraftEntry | undefined) {
  // A composer or a completed save can only change a draft that readDraft has restored.
  const current = drafts.get(alias)!;
  const draft = { bodies: { ...current.bodies }, failed: new Map(current.failed) };
  const storageKey = `biff:discussion:${alias}`;
  const stored = readJson(storageKey, isDraft) ?? { bodies: {} };
  // A failed edit changes the in-memory ID only. Even after several failures, compare
  // against the last ID this tab saved, never an intervening edit from another tab.
  const savedId = current.failed.has(key) ? current.failed.get(key) : current.bodies[key]?.id;
  // An empty value lets the reader clear the textarea while the editor stays open.
  if (entry) draft.bodies[key] = entry;
  else delete draft.bodies[key];
  if (entry?.body.trim()) stored.bodies[key] = entry;
  else {
    // A newer edit in another tab has its own ID. Leave that copy for the next reload.
    if (stored.bodies[key]?.id === savedId) delete stored.bodies[key];
  }
  if (writeJson(storageKey, { bodies: stored.bodies })) draft.failed.delete(key);
  else draft.failed.set(key, savedId);
  drafts.set(alias, draft);
  listeners.forEach((listener) => listener());
}

/** Whether a saved value holds a draft body for each thread. */
function isDraft(value: unknown): value is { bodies: Record<string, StoredEntry> } {
  return (
    isJsonObject(value) &&
    isJsonObject(value.bodies) &&
    Object.values(value.bodies).every(
      (entry) =>
        isJsonObject(entry) &&
        typeof entry.body === "string" &&
        (entry.id === undefined || typeof entry.id === "string") &&
        (entry.postId === undefined || typeof entry.postId === "string") &&
        (entry.line === undefined ||
          (isJsonObject(entry.line) &&
            (entry.line.id === undefined || typeof entry.line.id === "string") &&
            typeof entry.line.path === "string" &&
            typeof entry.line.line === "number" &&
            (entry.line.commitId === undefined || typeof entry.line.commitId === "string") &&
            (entry.line.baseCommitId === undefined ||
              typeof entry.line.baseCommitId === "string") &&
            (entry.line.needsReanchoring === undefined ||
              typeof entry.line.needsReanchoring === "boolean") &&
            (entry.line.side === "LEFT" || entry.line.side === "RIGHT"))),
    )
  );
}
