import type { Conversation, DiscussionComment } from "../shared/types";

interface Publication {
  id: string;
  localId: number;
  draftId?: string;
  kind: "comments" | "inline";
  comment: DiscussionComment;
  status: "saving" | "saved" | "error";
  observed?: boolean;
}

/** Keep submitted text visible across modal dismissal, navigation, and lagging cached reads. */
export class CommentPublications {
  private entries = new Map<string, Map<string, Publication>>();
  private listeners = new Set<() => void>();
  private version = 0;
  private nextId = -1_000_000;

  /** React needs a stable snapshot between publication changes. */
  getSnapshot() {
    return this.version;
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Show one immutable append as saving; retrying the same submission must not append it twice.
   *
   * Call this as each attempt starts, so a Retry shows the failed comment as saving again.
   */
  add(
    alias: string,
    id: string,
    kind: Publication["kind"],
    comment: Omit<DiscussionComment, "id">,
    draftId?: string,
  ) {
    let entries = this.entries.get(alias);
    if (!entries) {
      entries = new Map();
      this.entries.set(alias, entries);
    }
    const existing = entries.get(id);
    if (existing) {
      if (existing.status !== "error") return;
      existing.status = "saving";
    } else {
      const localId = this.nextId--;
      entries.set(id, {
        id,
        localId,
        draftId,
        kind,
        comment: { ...comment, id: localId },
        status: "saving",
      });
    }
    this.notify();
  }

  /** Install GitHub's receipt before clearing the draft, without waiting for a cached refresh. */
  acknowledge(alias: string, id: string, comment: DiscussionComment) {
    const entry = this.entries.get(alias)?.get(id);
    if (!entry) return;
    entry.comment = { ...entry.comment, ...comment };
    entry.status = "saved";
    this.notify();
  }

  /** Keep a failed append visible as unpublished; Activity offers its Retry. */
  fail(alias: string, id: string) {
    const entry = this.entries.get(alias)?.get(id);
    if (!entry || entry.status === "saved") return;
    entry.status = "error";
    this.notify();
  }

  /** A successful deletion can precede the first cached read that contains the publication. */
  remove(alias: string, kind: Publication["kind"], id: number) {
    const entries = this.entries.get(alias);
    if (!entries) return;
    for (const entry of entries.values()) {
      if (entry.kind === kind && entry.status === "saved" && entry.comment.id === id)
        entries.delete(entry.id);
    }
    this.notify();
  }

  /**
   * Prefer cached server values once present, but bridge reads that have not observed publication.
   *
   * Keep the local identity until the page reloads, like background-save queues: an open thread
   * must not disappear when its temporary ID becomes a GitHub ID, even after remounting.
   */
  project(alias: string, conversation: Conversation | undefined): Conversation | undefined {
    const entries = this.entries.get(alias);
    if (!entries?.size) return conversation;

    const result = {
      ...conversation,
      comments: [...(conversation?.comments ?? [])],
      inline: [...(conversation?.inline ?? [])],
      reviews: conversation?.reviews ?? [],
    };
    for (const entry of entries.values()) {
      const comments = result[entry.kind];
      const index =
        entry.status === "saved"
          ? comments.findIndex((comment) => comment.id === entry.comment.id)
          : -1;
      // Once a cache has included this comment, a later absence can mean it was deleted.
      if (index >= 0) entry.observed = true;
      else if (entry.observed) continue;

      const publication = { localId: entry.localId, draftId: entry.draftId, status: entry.status };
      const comment = { ...(index < 0 ? entry.comment : comments[index]), publication };
      if (index < 0) comments.push(comment);
      else comments[index] = comment;
    }

    return result;
  }

  /** Notify every mounted reader of the same PR. */
  private notify() {
    this.version++;
    this.listeners.forEach((listener) => listener());
  }
}

export const commentPublications = new CommentPublications();

/** The thread stays selected while GitHub replaces its temporary comment identity. */
export function publicationThreadId(comment: DiscussionComment, kind: "general" | "inline") {
  const id = comment.publication?.localId ?? comment.id;
  return kind === "general" ? `general:${id}` : `comment-${id}`;
}

/** Pending or failed submissions must not expose remote edit, reply, or resolution actions. */
export function publicationPending(comment: DiscussionComment) {
  return Boolean(comment.publication && comment.publication.status !== "saved");
}
