import type { ReviewThread, Discussion } from "../shared/discussion";
import type { GitHub } from "./github";
import { parsePrAlias } from "../shared/reviewAlias";
import { markRead } from "./discussionThreads";

interface Resolution {
  resolved: boolean;
  author: "user" | "agent";
  /** The read keys of the messages the reader saw, which procedures validate with `ReadKeys`. */
  keys?: string[];
}

/**
 * Resolve the same local/published thread regardless of which UI or agent route received the action.
 *
 * GitHub must acknowledge published changes before local state advances. Agent actions never read human messages.
 */
export async function resolveDiscussionThread(
  discussion: Pick<Discussion, "commentReads">,
  thread: ReviewThread,
  action: Resolution,
  github?: Pick<GitHub, "reviewThreads" | "resolveThread">,
) {
  const keys =
    action.author === "user"
      ? receiptSnapshot(
          action.keys,
          thread.messages.map((message) => `local:${message.id}`),
        )
      : [];
  const published = thread.messages.find((message) => message.published)?.published;
  if (published) {
    if (!github) throw new Error("GitHub is required to resolve a published thread");
    const { repo, number } = parsePrAlias(published.pr);
    const remote = (await github.reviewThreads(repo, number)).find(
      (entry) => entry.comments.nodes[0]?.databaseId === published.id,
    );
    if (!remote) throw new Error("Published thread not found on GitHub");
    await github.resolveThread(repo, number, remote.id, action.resolved);
  }

  thread.resolved = action.resolved;
  if (action.author === "user" && action.resolved) markRead(discussion, keys);
}

/**
 * Limit acknowledgement to the displayed message snapshot; late replies stay unread.
 *
 * A caller that sends no keys acknowledges every message available now. A displayed message may
 * have been deleted before the request arrived; its receipt is harmless.
 */
export function receiptSnapshot(keys: string[] | undefined, available: string[]): string[] {
  return keys === undefined ? available : [...new Set(keys)];
}
