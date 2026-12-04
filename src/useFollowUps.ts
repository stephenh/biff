import type { FollowUp } from "../shared/followUps";
import type { ChangeIdentity } from "../shared/progress";
import { matchesChange } from "../shared/progress";
import { useResource, resourceLabel } from "./api";
import { notifyResource, useResourceEvents } from "./resourceEvents";
import type { ReviewRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";
import type { FollowUpTarget } from "../server/trpc/review";

/** Keep personal flags synchronized across the diff, thread dialogs, and other tabs. */
export function useFollowUps(review?: ReviewRef) {
  const alias = review && reviewAlias(review);
  const resource = useResource<FollowUp[]>(
    review
      ? {
          key: `${alias}/follow-ups`,
          label: resourceLabel("Load follow-ups", review),
          load: (signal) => trpc.review.followUps.query({ review }, { signal }),
        }
      : null,
  );
  const saved = resource.data;
  useResourceEvents(resource.refreshQuiet, review ? "biff-follow-ups" : undefined);

  /**
   * Show the flag change now and save it in the background.
   *
   * Flagging a hunk also approves it on the server, so progress reloads once the save lands.
   */
  function save(write: FollowUpWrite, label: string) {
    if (!review) return;
    resource.mutate(
      label,
      (current) => flagged(current ?? [], write, review),
      async () => {
        const items = await trpc.review.setFollowUp.mutate({ review, ...write });
        notifyResource("biff-follow-ups");
        notifyResource("biff-progress");
        return items;
      },
    );
  }

  function hasHunk(block: ChangeIdentity) {
    return (saved ?? []).some((item) => item.type === "hunk" && matchesChange(item, block));
  }
  function hasThread(id: string) {
    return (saved ?? []).some(
      (item) => item.type === "thread" && (item.id === id || `github:${item.githubId}` === id),
    );
  }
  function hunk(block: ChangeIdentity, head: string, enabled: boolean) {
    save(
      { enabled, target: { type: "hunk", identity: block, head } },
      `${enabled ? "Follow up" : "Clear follow-up"} · ${block.path}`,
    );
  }
  function thread(id: string, enabled: boolean) {
    save({ enabled, target: { type: "thread", id } }, enabled ? "Follow up" : "Clear follow-up");
  }
  return {
    items: saved ?? [],
    ready: saved !== undefined,
    scope: resource.activity,
    activity: resource.activity,
    hasHunk,
    hasThread,
    hunk,
    thread,
  };
}

/** One flag change, replayed as is when the reader retries a failed save. */
interface FollowUpWrite {
  enabled: boolean;
  target: FollowUpTarget;
}

/**
 * The flags after one change, as far as the browser can tell before the server answers.
 *
 * A new thread flag needs the thread's label and location, which only the server has; it appears with the answer.
 */
function flagged(items: FollowUp[], write: FollowUpWrite, review: ReviewRef): FollowUp[] {
  const target = write.target;
  if (target.type === "thread") {
    const others = items.filter(
      (item) =>
        item.type !== "thread" ||
        (item.id !== target.id && `github:${item.githubId}` !== target.id),
    );
    return write.enabled ? items : others;
  }
  const others = items.filter(
    (item) => item.type !== "hunk" || !matchesChange(item, target.identity),
  );
  if (!write.enabled) return others;
  const { path, hash, oldLine, newLine, duplicate } = target.identity;
  const source = "repo" in review ? "pr" : "local";
  return [
    ...others,
    { type: "hunk", path, hash, oldLine, newLine, duplicate, head: target.head, source },
  ];
}
