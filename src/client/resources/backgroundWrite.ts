import { errorMessage } from "../../shared/errors";
import { activities } from "./activity";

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
      write: true,
      retry: () => void attempt(),
    };
    activities.update({ ...entry, status: "saving" });
    try {
      await write.send();
      activities.update({ ...entry, status: "saved", savedAt: Date.now() });
    } catch (cause) {
      write.failed?.();
      activities.update({
        ...entry,
        status: "error",
        error: errorMessage(cause),
      });
    }
  }
}
