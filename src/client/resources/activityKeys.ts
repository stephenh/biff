import type { ReviewLine } from "../../shared/discussions/discussion";

/**
 * Build every Activity key, so a reporter and the dialog that claims its entries agree on it.
 *
 * A reporter tags each entry with a key. A dialog's header claims keys while it is open, and shows
 * the entries tagged with them; the page header shows the rest. I.e. a comment dialog claims
 * `activityKeys.githubComments("acme/app/12")`, so a failed reply shows in that dialog's header.
 */
export const activityKeys = {
  /** A resource's reads and its `mutate` writes, such as `load:acme/app/12/conversation`. */
  load(resourceKey: string) {
    return `load:${resourceKey}`;
  },
  /** Loading a PR's pending review, which isn't a `useResource`. */
  pendingReviewLoad(alias: string) {
    return `load:${alias}/pending-review`;
  },
  /** Saving a PR's pending review. */
  pendingReview(alias: string) {
    return `pending-review:${alias}`;
  },
  /** Submitting a PR's review. */
  githubReview(alias: string) {
    return `github-review:${alias}`;
  },
  /** Posting GitHub comments and replies on a PR. */
  githubComments(alias: string) {
    return `github-comments:${alias}`;
  },
  /** Saving a local comment from a PR's line composer, one key per line. */
  localComment(alias: string, line: ReviewLine) {
    return `local-comment:${alias}:${JSON.stringify(line)}`;
  },
  /** Editing or deleting one comment, such as `inline:7` on GitHub or a local message ID. */
  commentEdit(alias: string, commentId: string) {
    return `comment-edit:${alias}:${commentId}`;
  },
  /** Marking a review's comments read. */
  commentReads(alias: string) {
    return `comment-reads:${alias}`;
  },
  /** Loading a review's follow-ups and saving their flags. */
  followUps(alias: string) {
    return `follow-ups:${alias}`;
  },
  /** Loading `@` mention suggestions for a PR, whatever the reader typed. */
  mentions(alias: string) {
    return `mentions:${alias}`;
  },
  /** Copying selected diff text in one reading pane. `pane` tells panes apart, such as a `useId`. */
  copySelection(pane: string) {
    return `copy-selection:${pane}`;
  },
  /** Preparing a review's files on the server. */
  reconciliation(alias: string) {
    return `reconciliation:${alias}`;
  },
  /** Indexing a review's symbols for one head and base. */
  symbols(
    alias: string | undefined,
    head: string | undefined,
    base: string | undefined,
    single: boolean,
  ) {
    return `symbols:${alias}:${head}:${base}:${single}`;
  },
  /** Refreshing one inbox tab, such as `inbox:requested`. */
  inbox(tab: string) {
    return `inbox:${tab}`;
  },
  /** Saving one inbox tab's repository filter. */
  inboxPreferences(tab: string) {
    return `inbox-preferences:${tab}`;
  },
  /** Archiving, snoozing, restoring, or undoing one of those in the inbox. */
  inboxTriage() {
    return "inbox-triage";
  },
  /** Acknowledging a PR's new changes, from the inbox or the PR's overview. */
  newChanges() {
    return "new-changes";
  },
  /** Starting a new local review on a reused bookmark. */
  newReview(alias: string) {
    return `new-review:${alias}`;
  },
  /** Saving files the reader edited in a working copy's diff. */
  fileEdits(workingCopy: string) {
    return `file-edits:${workingCopy}`;
  },
  /** Adding or discovering working copies. */
  workingCopies() {
    return "working-copies:update";
  },
};
