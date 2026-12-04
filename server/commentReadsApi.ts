import type { Storage } from "./storage";
import { commentReadSnapshot, commentReads, reviewIdentity } from "./reviewStore";
import type { Activity } from "../shared/inbox";
import { commentReadKey, isAutoReadAuthor } from "../shared/commentActivity";

/** Limit acknowledgement to the displayed message snapshot; late replies stay unread. */
export function receiptSnapshot(value: unknown, available: string[]): string[] {
  if (value === undefined) return available;
  // A displayed message may have been deleted before this request arrived; its receipt is harmless.
  if (
    !Array.isArray(value) ||
    value.length > 10000 ||
    value.some((key) => typeof key !== "string" || key.length === 0 || key.length > 200)
  )
    throw new Error("Invalid thread read keys");
  return [...new Set(value as string[])];
}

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
