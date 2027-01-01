import type { HunkIdentity } from "../diffs/hunkIdentity";
import type { ReviewLine } from "../discussions/discussion";

/** Identifies the hunk at a specific head or the thread where a write sets or clears a follow-up flag. */
export type FollowUpTarget =
  | { type: "hunk"; identity: HunkIdentity; head: string }
  | { type: "thread"; id: string };

export interface HunkFollowUp extends HunkIdentity {
  type: "hunk";
  head: string;
  source: "pr" | "local";
}
export interface ThreadFollowUp {
  type: "thread";
  id: string;
  label: string;
  location: ReviewLine;
  githubId?: number;
}
export type FollowUp = HunkFollowUp | ThreadFollowUp;

/** A follow-up's list key, from its identity, so it stays the same when files are reordered. */
export function followUpKey(item: FollowUp): string {
  return item.type === "thread"
    ? item.id
    : `hunk:${item.path}:${item.hash}:${item.duplicate ? `${item.oldLine}:${item.newLine}` : "unique"}`;
}
