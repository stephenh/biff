import { useSyncExternalStore } from "react";
import type { PullRequestRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";

interface Entry {
  body: string;
}
interface DiscussionDraft {
  bodies: Record<string, Entry>;
  error?: string;
}
const drafts = new Map<string, DiscussionDraft>();
const listeners = new Set<() => void>();

/**
 * The PR's reply drafts, one per thread, saved in localStorage so closing a dialog or leaving the
 * page keeps them.
 */
export function useDiscussionDraft(pr: PullRequestRef, key: string) {
  const alias = reviewAlias(pr);
  const draft = useSyncExternalStore(subscribe, () => readDraft(alias));
  const entry = draft.bodies[key];

  /** Save this thread's draft; it stays in memory even when localStorage can't save it. */
  function setComment(body: string) {
    const current = readDraft(alias);
    saveDraft(alias, { ...current, bodies: { ...current.bodies, [key]: { body } } });
  }

  /** A delayed acknowledgement can remove only the exact draft that was submitted; says whether it did. */
  function acknowledge(): boolean {
    const current = readDraft(alias);
    if (current.bodies[key] !== entry) return false;
    const bodies = { ...current.bodies };
    delete bodies[key];
    saveDraft(alias, { ...current, bodies });
    return true;
  }

  return { comment: entry?.body ?? "", error: draft.error, setComment, acknowledge };
}

/** Subscribe independently of whichever modal is open. */
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Restore a stored draft once; subsequent consumers share its immutable snapshot. */
function readDraft(alias: string): DiscussionDraft {
  const existing = drafts.get(alias);
  if (existing) return existing;
  let draft: DiscussionDraft = { bodies: {} };
  try {
    const saved = JSON.parse(
      localStorage.getItem(`biff:discussion:${alias}`) ?? "null",
    ) as DiscussionDraft | null;
    if (
      saved?.bodies &&
      Object.values(saved.bodies).every((entry) => entry && typeof entry.body === "string")
    )
      draft = saved;
  } catch {
    /* Invalid stored drafts must not prevent reading discussion. */
  }
  drafts.set(alias, draft);
  return draft;
}

/** Save the drafts to localStorage, keep them in memory, then tell mounted hooks they changed. */
function saveDraft(alias: string, draft: DiscussionDraft) {
  try {
    localStorage.setItem(`biff:discussion:${alias}`, JSON.stringify(draft));
    draft = { ...draft, error: undefined };
  } catch {
    draft = {
      ...draft,
      error:
        "Draft retained in this tab, but browser storage failed. Avoid reloading before publishing.",
    };
  }
  drafts.set(alias, draft);
  listeners.forEach((listener) => listener());
}
