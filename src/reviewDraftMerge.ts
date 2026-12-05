import type { DraftComment, ReviewDraft } from "../shared/types";

/** Keep newer text while accepting server-computed locations for existing comments. */
export function mergeAttachments(current: ReviewDraft, saved: ReviewDraft): ReviewDraft {
  return {
    ...current,
    version: Math.max(current.version ?? 0, saved.version ?? 0),
    currentHead: saved.currentHead,
    currentBase: saved.currentBase,
    comments: current.comments.map((comment) => {
      const match = saved.comments.find((entry) => entry.id === comment.id);
      return match && !comment.reanchor ? { ...match, body: comment.body } : comment;
    }),
  };
}

/**
 * Keep the draft comments a publication did not send, and give sent ones that are still here a new identity.
 *
 * A published comment leaves the draft only if its text still matches what was sent, so typing
 * during the request survives. A re-anchored comment must also still be on the line that was sent.
 * When the server forked a sent comment, the remaining copy becomes that fork; otherwise it gets a
 * fresh ID, so a retry cannot publish it twice.
 */
export function unpublishedComments(
  current: DraftComment[],
  sent: DraftComment[],
  confirmed?: ReviewDraft,
): DraftComment[] {
  return current
    .filter(
      (comment) =>
        !sent.some(
          (entry) =>
            (sameComment(entry, comment) ||
              (comment.supersedes === entry.id &&
                comment.body === entry.body &&
                samePublicationAnchor(comment, entry))) &&
            (!comment.reanchor ||
              (entry.path === comment.path &&
                entry.side === comment.side &&
                entry.line === comment.line)),
        ),
    )
    .map((comment) => {
      if (!sent.some((entry) => entry.id === comment.id)) return comment;
      const fork = confirmed?.comments.find(
        (entry) => entry.supersedes === comment.id && entry.body === comment.body,
      );
      return fork ? { ...fork, body: comment.body } : { ...comment, id: crypto.randomUUID() };
    });
}

/** Server attachment updates may change coordinates, but never acknowledge a newer text edit or removal. */
export function sameDraftIntent(left: ReviewDraft, right: ReviewDraft): boolean {
  return (
    left.body === right.body &&
    left.comments.length === right.comments.length &&
    left.comments.every((comment, index) => {
      const other = right.comments[index];
      return (
        sameComment(comment, other) &&
        (!(comment.reanchor || other.reanchor) ||
          (comment.path === other.path &&
            comment.side === other.side &&
            comment.line === other.line))
      );
    })
  );
}

/** Distinguish our own acknowledgement from unrelated edits returned in the same server snapshot. */
export function publicationResultMatches(
  before: ReviewDraft,
  sent: ReviewDraft,
  after: ReviewDraft,
): boolean {
  const body = before.body === sent.body ? "" : before.body;
  if (body !== after.body) return false;
  const remaining = before.comments.filter(
    (comment) => !sent.comments.some((entry) => sameComment(entry, comment)),
  );
  if (remaining.length !== after.comments.length) return false;
  return after.comments.every((comment) => {
    const prior = remaining.find(
      (entry) => entry.id === comment.id || entry.id === comment.supersedes,
    );
    return prior?.body === comment.body;
  });
}

/** Acknowledgement matches text as well as identity so a newer edit is never cleared. */
function sameComment(left: DraftComment, right: DraftComment): boolean {
  return (
    left.body === right.body &&
    (left.id && right.id
      ? left.id === right.id
      : left.path === right.path && left.line === right.line && left.side === right.side)
  );
}

/** A fork explicitly moved to another hunk must not be consumed because its words match an older submission. */
function samePublicationAnchor(left: DraftComment, right: DraftComment): boolean {
  if (left.anchor && right.anchor)
    return (
      left.side === right.side &&
      left.anchor.change.path === right.anchor.change.path &&
      left.anchor.change.hash === right.anchor.change.hash &&
      left.anchor.offset === right.anchor.offset
    );
  return left.path === right.path && left.side === right.side && left.line === right.line;
}
