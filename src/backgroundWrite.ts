/** One write a feature sends without making the reader wait for it. */
export interface BackgroundWrite {
  /**
   * Identifies the write's Activity entry. A later write with the same ID replaces the entry, so
   * resubmitting the same review, or saving a draft again after a failure, shows one entry.
   */
  id?: string;
  /** The Activity scope that shows this write, so an open dialog can show its own failures. */
  scope: string;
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
  const id = write.id ?? `${write.scope}:${crypto.randomUUID()}`;
  void attempt();

  /** Each attempt replaces this write's one Activity entry. */
  async function attempt() {
    const entry = { id, scope: write.scope, label: write.label, retry: () => void attempt() };
    writeReceipts.update({ ...entry, status: "saving" });
    try {
      await write.send();
      writeReceipts.update({ ...entry, status: "saved", savedAt: Date.now() });
    } catch (cause) {
      write.failed?.();
      writeReceipts.update({
        ...entry,
        status: "error",
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }
}

/** One write's entry in Activity. */
export interface WriteReceipt {
  id: string;
  scope: string;
  label: string;
  status: "saving" | "saved" | "error";
  error?: string;
  savedAt?: number;
  retry(): void;
}

/** Keep write receipts alive across modal dismissal and SPA navigation. */
class WriteReceipts {
  private receipts = new Map<string, WriteReceipt>();
  private listeners = new Set<() => void>();
  private snapshot: WriteReceipt[] = [];

  /** Subscribe without tying background work to the view that started it. */
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** React requires a stable snapshot until a receipt changes. */
  getSnapshot() {
    return this.snapshot;
  }

  /** Replace only this entity's receipt; other saves and failures remain visible. */
  update(receipt: WriteReceipt) {
    this.receipts.set(receipt.id, receipt);
    this.notify();
  }

  /** Retire a failed append only when a later acknowledged operation fulfilled that exact intent. */
  acknowledgeFailed(id: string) {
    const receipt = this.receipts.get(id);
    if (receipt?.status !== "error") return;
    this.update({ ...receipt, status: "saved", error: undefined, savedAt: Date.now() });
  }

  /** Successful feedback expires; errors remain until a new attempt succeeds. */
  clearSaved(before: number) {
    for (const receipt of this.receipts.values()) {
      if (receipt.status === "saved" && receipt.savedAt! <= before)
        this.receipts.delete(receipt.id);
    }
    if (this.receipts.size === this.snapshot.length) return;
    this.notify();
  }

  /** Publish a stable snapshot when receipts change. */
  private notify() {
    this.snapshot = [...this.receipts.values()];
    this.listeners.forEach((listener) => listener());
  }
}

/** Every background write's receipt, for Activity and the unsaved-work warning. */
export const writeReceipts = new WriteReceipts();
