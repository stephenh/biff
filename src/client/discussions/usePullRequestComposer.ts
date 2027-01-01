import { useEffect, useState } from "react";
import type { PullRequest } from "../../shared/pullRequests/pullRequests";
import type { PendingComment } from "../../shared/discussions/pendingReview";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import type { CommentSelection, LineThread } from "./lineComments";
import { pendingThreadId } from "./githubCommentThreads";
import type { LocalDiscussion } from "./LocalDiscussion";
import type { PendingReviewState } from "./usePendingReview";
import type { useConversation } from "./useConversation";
import { useStableCallback } from "../ui/reactHooks";
import { inReview, useDiscussionDrafts, type DiscussionDraftEntry } from "./useDiscussionDraft";

/**
 * Compose a comment on a PR line. The reader can ask AI, send the comment to the PR's coding agent,
 * post it to GitHub, or add it to the pending review.
 *
 * Each line and thread keeps its own unsent text, so closing a composer and opening another does
 * not lose either. A saved review comment opens with its saved text. While a saved review comment
 * is being re-anchored, the composer at its new line starts with its text, and saving it there
 * moves the comment.
 */
export function usePullRequestComposer(options: {
  pr: PullRequestRef;
  pullRequest: PullRequest;
  pendingReview: PendingReviewState;
  threads: LineThread[];
  conversation: ReturnType<typeof useConversation>;
  local: LocalDiscussion;
  /** The saved review comment the reader is moving to a new line. */
  reanchorPendingCommentId?: string;
  /** Called whenever a review comment saves, which finishes moving a re-anchored one. */
  onReviewCommentSaved(): void;
}) {
  const pr = options.pr;
  const pendingReview = options.pendingReview;
  const head = options.pullRequest.head.sha;
  const base = options.pullRequest.base.sha;
  const reanchorId = options.reanchorPendingCommentId;
  const [active, setActive] = useState<CommentSelection>();
  const drafts = useDiscussionDrafts(pr, `${base}:${head}`);
  const { unsent, detached } = unsentEdits(
    drafts.bodies,
    options.threads,
    pendingReview.content.comments,
  );
  const thread = options.threads.find((entry) => entry.id === active?.threadId);
  const draft = thread?.pendingComment;
  const moving =
    reanchorId && !active?.threadId
      ? pendingReview.content.comments.find((entry) => entry.id === reanchorId)
      : undefined;
  // A comment follows its ID when the reader moves it onto a line with an unsent draft.
  const bodyKey = moving?.id ? pendingThreadId(moving.id) : active ? draftKey(active) : "";
  const bodyEntry = drafts.bodies[bodyKey];
  // The original comment can disappear while the editor is open or between visits.
  const recovered = !draft && !moving && active?.threadId ? bodyEntry?.line : undefined;
  const needsReanchoring = Boolean(draft?.needsReanchoring || recovered?.needsReanchoring);
  const body = bodyEntry?.body ?? moving?.body ?? draft?.body ?? active?.initialBody ?? "";
  const saving = pendingReview.isPosting(moving?.id ?? draft?.id ?? recovered?.id);

  // A reload or another tab can confirm a transfer without this tab receiving the save response.
  useEffect(() => {
    if (!pendingReview.confirmed) return;
    for (const [key, entry] of Object.entries(drafts.bodies)) {
      // Another tab saving the same draft must not clear this tab's open editor.
      if (key === bodyKey) continue;
      if (inReview(pendingReview.confirmed, key, entry)) drafts.acknowledge(key);
    }
  }, [pendingReview.confirmed, bodyKey]);

  /** Preserve the source comparison when the overview removes an outdated comment mid-edit. */
  function setBody(value: string) {
    if (!active) return;
    const source = moving ?? draft ?? recovered;
    const { path, side, line } = source ?? active.line;
    drafts.setComment(bodyKey, value, {
      id: source?.id,
      path,
      side,
      line,
      commitId: source?.commitId ?? head,
      baseCommitId: source?.baseCommitId ?? base,
      needsReanchoring: source?.needsReanchoring,
    });
  }

  /** Add the comment to the pending review or post it to GitHub immediately. */
  function save(publish: boolean) {
    if (!active || !body.trim() || (publish && needsReanchoring)) return;
    // Ask before adding a separate copy of a comment GitHub may have accepted. An immediate
    // retry reuses the original ID, and an outdated edit still needs a new line before publication.
    if (
      recovered?.id &&
      !publish &&
      !needsReanchoring &&
      !window.confirm(
        "The original draft is no longer pending. Check GitHub first to avoid posting twice. Add this as a separate review comment?",
      )
    )
      return;

    const edit = {
      line: active.line,
      body,
      existing: moving ?? draft,
      recovered,
      reanchor: Boolean(moving),
      draft: drafts.submission(bodyKey),
    };
    const id = publish
      ? pendingReview.postComment(edit, options.conversation)
      : pendingReview.addComment(edit);
    options.onReviewCommentSaved();
    setActive(undefined);
    if (publish) active.onSubmitted?.();
    return id;
  }

  /** Remove only this pending comment; publication and the other pending comments are unchanged. */
  function deleteReviewComment() {
    if (!draft) return;
    pendingReview.deleteComment(draft);
    drafts.acknowledge(bodyKey);
    setActive(undefined);
  }

  /** Clearing an editor does not delete the saved review comment. Only Delete does that. */
  function close() {
    if (bodyEntry && !bodyEntry.body.trim()) drafts.acknowledge(bodyKey);
    setActive(undefined);
  }

  // An Activity retry can finish after the reader reopened this line or started another draft.
  const stillEditing = useStableCallback(
    (selection: CommentSelection, entry: DiscussionDraftEntry | undefined) =>
      active === selection && bodyEntry === entry,
  );

  // While an agent is attached to the PR, private comments go to that agent, not to a new Claude
  // conversation. A line with an unsent AI question keeps Ask AI, because the reader can reopen that
  // question only through Ask AI.
  const askTarget =
    options.local.agentAttached && active && !options.local.hasQuestion(active.line)
      ? ("agent" as const)
      : ("ai" as const);

  /** Send the text to `askTarget`. With an empty composer, open the AI question composer instead. */
  async function ask() {
    if (!active) return;
    if (!body.trim()) options.local.startQuestion(active);
    else {
      const submissionId = bodyEntry?.id ?? fallbackAskId(active);
      if (askTarget === "agent") await options.local.create(active, body, submissionId);
      else
        await options.local.ask(active, body, submissionId, () => stillEditing(active, bodyEntry));
      if (bodyEntry) drafts.acknowledge(bodyKey);
      if (!stillEditing(active, bodyEntry)) return;
    }
    setActive(undefined);
  }

  return {
    active,
    setActive,
    close,
    thread,
    body,
    bodyKey,
    draftError: drafts.error(bodyKey),
    detached,
    saving,
    needsReanchoring,
    unsent: unsent.size > 0 || options.local.hasUnsentQuestion,
    hasLineDraft: (line: CommentSelection["line"]) =>
      unsent.has(draftKey({ line })) || options.local.hasQuestion(line),
    setBody,
    saveComment: () => save(true),
    saveReviewComment: () => save(false),
    deleteReviewComment,
    ask,
    askTarget,
  };
}

// An unedited `initialBody` has no draft entry. Keep one submission ID per selection, so
// retrying Ask AI or Send to agent cannot post the text twice, even after the reader starts another
// AI question.
const fallbackAskIds = new WeakMap<CommentSelection, string>();

/** Return a stable submission ID for an unedited composer selection. */
function fallbackAskId(selection: CommentSelection): string {
  let id = fallbackAskIds.get(selection);
  if (!id) {
    id = crypto.randomUUID();
    fallbackAskIds.set(selection, id);
  }
  return id;
}

/** A new comment and edits to existing drafts can share a line without sharing text. */
function draftKey(selection: CommentSelection): string {
  const { path, side, line } = selection.line;
  return selection.threadId ?? `${path}:${side}:${line}`;
}

/**
 * Protect unsent text during updates and recover edits after a pending comment disappears.
 *
 * The comment shortcut opens line drafts. Edits to a pending comment have their own key,
 * so submitting or deleting that comment can remove the only way to reopen the edit.
 */
function unsentEdits(
  bodies: Record<string, DiscussionDraftEntry>,
  threads: LineThread[],
  comments: PendingComment[],
) {
  const detached = new Map<string, CommentSelection>();
  const unsent = new Set<string>();
  for (const [key, entry] of Object.entries(bodies)) {
    // An optimistic preview already represents the draft until the server accepts or drops it.
    if (!entry.body.trim() || inReview(comments, key, entry)) continue;
    // The first deployment stored line keys without a location. Paths can contain colons.
    const lineDraft = entry.line
      ? key === draftKey({ line: entry.line })
      : /:(LEFT|RIGHT):\d+$/.test(key);
    if (!lineDraft && !threads.some((item) => item.id === key)) {
      // The first deployment saved no location. An unreachable edit must not block a PR update.
      if (!entry.line) continue;
      detached.set(key, { line: entry.line, threadId: key });
    }
    unsent.add(key);
  }
  return { unsent, detached };
}
