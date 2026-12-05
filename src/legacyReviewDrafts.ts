import type { DraftComment, ReviewDraft } from "../shared/types";
import type { PullRequestRef } from "../server/trpc/refs";
import { trpc } from "./trpc";

/**
 * Import drafts that older releases kept only in this browser into the server's draft.
 *
 * A draft without a server version never reached the server. Its comments get stable IDs, so a
 * repeat import cannot add them twice, and its summary only carries over for the same head.
 * Returns the server's draft after the last import.
 */
export async function importLegacyDrafts(
  pr: PullRequestRef,
  drafts: ReviewDraft[],
  remote: ReviewDraft,
  head: string,
  base?: string,
): Promise<ReviewDraft> {
  let saved = remote;
  for (const source of drafts) {
    if (source.version !== undefined) continue;
    const comments = await Promise.all(
      source.comments.map(async (comment, index) => ({
        ...comment,
        id: comment.id ?? (await legacyCommentId(pr, source.commitId, comment, index)),
        commitId: comment.commitId ?? source.commitId,
        baseCommitId: comment.baseCommitId ?? (source.commitId === head ? base : undefined),
      })),
    );
    const body = source.commitId === head ? source.body : "";
    if (comments.length || body.trim())
      saved = await trpc.pr.saveReviewDraft.mutate({
        pr,
        ...source,
        comments,
        body,
        version: saved.version ?? 0,
        importing: true,
      });
  }
  return saved;
}

/** Retain old summaries and original coordinates as recovery, even when their hunk no longer matches. */
export function readOlderDrafts(alias: string, commitId: string): ReviewDraft[] {
  const prefix = `biff:review:${alias}`;
  const drafts = new Map<string, ReviewDraft>();
  const legacy = readStoredDraft(prefix);
  if (legacy) drafts.set(legacy.commitId, legacy);
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(`${prefix}:`) && !key?.startsWith(`biff:review-recovery:${alias}:`))
        continue;
      const saved = readStoredDraft(key);
      if (saved) drafts.set(key.startsWith(`biff:review-recovery:`) ? key : saved.commitId, saved);
    }
  } catch {
    /* Recovery must not prevent opening the current review. */
  }
  return [...drafts.entries()]
    .filter(
      (entry) =>
        (entry[1].commitId !== commitId || entry[0].startsWith("biff:review-recovery:")) &&
        (entry[1].body.trim() || entry[1].comments.length),
    )
    .map((entry) => entry[1]);
}

/** Corrupt browser data never replaces a durable server draft. */
export function readStoredDraft(key: string): ReviewDraft | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "null") as ReviewDraft | null;
    if (
      value &&
      typeof value.body === "string" &&
      typeof value.commitId === "string" &&
      Array.isArray(value.comments)
    )
      return value;
  } catch {
    /* Keep server recovery available when browser storage is unreadable. */
  }
}

/**
 * A deterministic import ID makes repeat migration safe across reloads, tabs, and server restarts.
 *
 * The hash includes the PR's old API path, as it always has. Hashing anything else would give an
 * already imported comment a new ID, and the server would import it a second time.
 */
async function legacyCommentId(
  pr: PullRequestRef,
  commitId: string,
  comment: DraftComment,
  index: number,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([
        `/api/github/pr/${pr.repo}/${pr.number}`.toLowerCase(),
        commitId,
        index,
        comment.path,
        comment.side,
        comment.line,
        comment.body,
      ]),
    ),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
