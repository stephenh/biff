import type { Storage } from "./storage";
import { commentReadSnapshot, commentReads, reviewIdentity } from "./reviewStore";
import type { Activity } from "../shared/inbox";
import { commentReadKey, isAutoReadAuthor } from "../shared/commentActivity";

/** Persist automatic acknowledgements through the same receipt store as explicit reads. */
export async function autoReadComments(
  storage: Storage,
  pr: string,
  events: Activity[],
): Promise<void> {
  const saved = new Set(commentReadSnapshot(storage, pr));
  const keys = events
    .filter((event) => isAutoReadAuthor(event.actor))
    .map(commentReadKey)
    .filter((key) => !saved.has(key));
  if (keys.length) await commentReads(storage, (await reviewIdentity(storage, pr)).id, keys);
}
