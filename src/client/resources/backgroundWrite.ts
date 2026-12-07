import { errorMessage } from "../../shared/errors";
/** One write a feature sends without making the reader wait for it. */
export interface BackgroundWrite {
  /**
   * Identifies the write's Activity entry. A later write with the same ID replaces the entry, so
   * resubmitting the same review, or saving a draft again after a failure, shows one entry.
   */
  id?: string;
  /** The Activity key a dialog claims to show this write, so it can show its own failures. */
  activityKey: string;
  /** What the write does, for Activity, such as "Review src/app.ts". */
  label: string;
  /** Send the write. Retry calls this again, so it must be safe to repeat. */
  send(): Promise<void>;
  /** Undo the optimistic change, typically by reloading the server's state. */
  failed?(): void;
}

/**
 * Send a write without making the caller wait for it.
 *
 * Activity shows it as saving, then briefly as saved. A failure stays in Activity, with a Retry
 * that sends the same write again, until a retry succeeds.
 */
export function backgroundWrite(write: BackgroundWrite): void {
  const id = write.id ?? `${write.activityKey}:${crypto.randomUUID()}`;
  void attempt();

  /** Each attempt replaces this write's one Activity entry. */
  async function attempt() {
    const entry = {
      id,
      activityKey: write.activityKey,
      label: write.label,
      retry: () => void attempt(),
    };
    writeEntries.update({ ...entry, status: "saving" });
    try {
      await write.send();
      writeEntries.update({ ...entry, status: "saved", savedAt: Date.now() });
    } catch (cause) {
      write.failed?.();
      writeEntries.update({
        ...entry,
        status: "error",
        error: errorMessage(cause),
      });
    }
  }
}

/** One write's entry in Activity. */
export interface WriteEntry {
  id: string;
  activityKey: string;
  label: string;
  status: "saving" | "saved" | "error";
  error?: string;
  savedAt?: number;
  retry(): void;
}

/**
 * Every background write's Activity entry, kept at module level so it outlives the dialog or page
 * that started it.
 */
class WriteEntries {
  private entries = new Map<string, WriteEntry>();
  private listeners = new Set<() => void>();
  private snapshot: WriteEntry[] = [];

  /** Subscribe without tying background work to the view that started it. */
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** React requires a stable snapshot until an entry changes. */
  getSnapshot() {
    return this.snapshot;
  }

  /** Replace only this entity's entry; other saves and failures remain visible. */
  update(entry: WriteEntry) {
    this.entries.set(entry.id, entry);
    this.notify();
  }

  /** Successful feedback expires; errors remain until a new attempt succeeds. */
  clearSaved(before: number) {
    for (const entry of this.entries.values()) {
      if (entry.status === "saved" && entry.savedAt! <= before) this.entries.delete(entry.id);
    }
    if (this.entries.size === this.snapshot.length) return;
    this.notify();
  }

  /** Copy the entries into a new snapshot, then tell the listeners. */
  private notify() {
    this.snapshot = [...this.entries.values()];
    this.listeners.forEach((listener) => listener());
  }
}

/** Every background write's entry, for Activity and the unsaved-work warning. */
export const writeEntries = new WriteEntries();
