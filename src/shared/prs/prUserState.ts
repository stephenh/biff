/** The reader's manual archive and snooze choices for one PR. Deadlines use epoch milliseconds. */
export interface PrUserState {
  archived: boolean;
  restoredUntil: number;
  snoozeUntil: number;
}

export type PrUserAction = "archive" | "restore" | "snooze" | "unsnooze";

const day = 86_400_000;

/** Return the reader's choices after one action, leaving the previous state intact for Undo. */
export function applyPrUserAction(
  previous: PrUserState,
  action: PrUserAction,
  now: number,
): PrUserState {
  switch (action) {
    case "archive":
      return { ...previous, archived: true };
    case "restore":
      return { ...previous, archived: false, restoredUntil: now + 7 * day };
    case "snooze":
      return { ...previous, snoozeUntil: now + day };
    case "unsnooze":
      return { ...previous, snoozeUntil: 0 };
  }
}
