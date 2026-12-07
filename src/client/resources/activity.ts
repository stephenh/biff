import { useEffect, useId, useLayoutEffect, useRef, useSyncExternalStore } from "react";

/** One entry in Activity: a read, a save a component reports itself, or a background write. */
export interface ActivityEntry {
  id: string;
  /** Decides which header shows the entry; see `activityKeys`. */
  activityKey: string;
  label: string;
  status: "loading" | "saving" | "saved" | "error";
  /**
   * Whether `backgroundWrite` owns the entry. A write's entry outlives the page that started it,
   * counts as unsaved work until it saves, and leaves Activity 2.5 s after it saves. Only writes
   * reach "saved".
   */
  write: boolean;
  error?: string;
  /** When a write saved, in epoch ms; Activity removes it 2.5 s later. */
  savedAt?: number;
  retry?: () => void;
}

/**
 * Hold every Activity entry, and which open dialog claims each Activity key.
 *
 * Reporters and dialogs only share a key, not a component tree, because a reporter is often not
 * inside the dialog that shows its entries. It lives at module level, so a background write's
 * entry outlives the dialog or page that started it.
 */
class Activity {
  private entries = new Map<string, ActivityEntry>();
  private claims = new Map<string, { keys: readonly string[]; order: number }>();
  private claimCount = 0;
  private listeners = new Set<() => void>();
  private snapshot: ActivityEntry[] = [];

  /**
   * Call `listener` when the entries change, and return the unsubscribe, as React's
   * `useSyncExternalStore` expects.
   */
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Every entry; a new array after each change, as `useSyncExternalStore` expects. */
  getSnapshot() {
    return this.snapshot;
  }

  /** Add or replace the entry with `entry.id`; other entries stay as they are. */
  update(entry: ActivityEntry) {
    this.entries.set(entry.id, entry);
    this.notify();
  }
  remove(id: string) {
    if (this.entries.delete(id)) this.notify();
  }

  /** Remove writes that saved at or before `before`. Failed writes stay until a retry saves. */
  clearSaved(before: number) {
    let removed = false;
    for (const entry of this.entries.values())
      if (entry.status === "saved" && entry.savedAt! <= before)
        removed = this.entries.delete(entry.id) || removed;
    if (removed) this.notify();
  }

  /**
   * Claim `keys` for the open dialog `id`, and return a release for when it closes.
   *
   * Claiming again with the same `id` replaces its keys but keeps its place in line. So a dialog
   * whose keys change doesn't take keys back from a dialog that opened on top of it.
   */
  claim(id: string, keys: readonly string[]) {
    const order = this.claims.get(id)?.order ?? ++this.claimCount;
    this.claims.set(id, { keys, order });
    this.notify();
    return () => {
      if (this.claims.delete(id)) this.notify();
    };
  }

  /**
   * The open dialog that shows `activityKey`'s entries, or undefined for the page header.
   *
   * When several open dialogs claim the key, the one that opened last shows it. A nested dialog
   * opens after the dialog beneath it, so it wins. I.e. while a thread dialog (order 3) is open on
   * top of file comments (order 2), both claiming `github-comments:acme/app/12`, the thread dialog
   * shows that key's entries; closing it releases order 3 and file comments shows them again.
   */
  claimant(activityKey: string): string | undefined {
    let latest: { id: string; order: number } | undefined;
    for (const [id, claim] of this.claims) {
      if (!claim.keys.includes(activityKey)) continue;
      if (!latest || claim.order > latest.order) latest = { id, order: claim.order };
    }
    return latest?.id;
  }

  /** Copy the entries into a new snapshot, then tell the listeners. */
  private notify() {
    this.snapshot = [...this.entries.values()];
    this.listeners.forEach((listener) => listener());
  }
}

export const activities = new Activity();

/** Every Activity entry, re-rendering the component when one changes. */
export function useActivityEntries(): ActivityEntry[] {
  return useSyncExternalStore(
    (listener) => activities.subscribe(listener),
    () => activities.getSnapshot(),
  );
}

/** Whether a background write is still saving or has failed, so leaving would lose it. */
export function hasUnsavedWrites(entries: ActivityEntry[]): boolean {
  return entries.some((entry) => entry.write && entry.status !== "saved");
}

/**
 * Register meaningful work, not individual polling requests or open event streams.
 *
 * Returns the entry's Activity key, which is `activityKey` or, without one, a key unique to this
 * component, so the dialog it renders in can claim it.
 */
export function useActivity(entry: {
  activityKey?: string;
  label: string;
  kind?: "loading" | "saving";
  loading?: boolean;
  error?: string;
  retry?: () => void;
}): string {
  const id = useId();
  const activityKey = entry.activityKey ?? id;
  const retry = useRef(entry.retry);
  retry.current = entry.retry;
  const retryable = Boolean(entry.retry);

  useEffect(() => {
    if (entry.loading || entry.error)
      activities.update({
        id,
        activityKey,
        label: entry.label,
        status: entry.error ? "error" : (entry.kind ?? "loading"),
        write: false,
        error: entry.error || undefined,
        ...(retryable ? { retry: () => retry.current?.() } : {}),
      });
    else activities.remove(id);
  }, [id, activityKey, entry.label, entry.kind, entry.loading, entry.error, retryable]);
  useEffect(() => () => activities.remove(id), [id]);
  return activityKey;
}

/**
 * Claim `keys` while `open`, and return the claim's ID, which the header's indicator shows.
 *
 * The claim starts when the dialog opens and ends when it closes or unmounts. A later change to
 * `keys` updates the claim without moving it, so the first effect holds the claim and the second
 * only replaces its keys.
 */
export function useActivityClaim(keys: readonly string[], open: boolean): string {
  const id = useId();
  const joined = keys.join("\n");
  const latest = useRef(keys);
  latest.current = keys;

  // Layout effects claim before paint, so a dialog's entries never flash in the page header.
  useLayoutEffect(() => {
    if (open) return activities.claim(id, latest.current);
  }, [id, open]);
  useLayoutEffect(() => {
    if (open) activities.claim(id, latest.current);
  }, [id, open, joined]);
  return id;
}
