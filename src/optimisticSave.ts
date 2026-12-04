export interface BackgroundSave {
  id: string;
  scope: string;
  label: string;
  status: "saving" | "saved" | "error";
  error?: string;
  savedAt?: number;
  retry(): void;
}

/** Keep save receipts alive across modal dismissal and SPA navigation. */
export class BackgroundSaveRegistry {
  private receipts = new Map<string, BackgroundSave>();
  private listeners = new Set<() => void>();
  private snapshot: BackgroundSave[] = [];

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
  update(receipt: BackgroundSave) {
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

export const backgroundSaves = new BackgroundSaveRegistry();
