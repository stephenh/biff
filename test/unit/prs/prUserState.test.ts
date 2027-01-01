import { describe, expect, it } from "bun:test";
import { applyPrUserAction } from "../../../src/shared/prs/prUserState";

describe("prUserState", () => {
  const now = Date.UTC(2026, 0, 1);
  const tomorrow = Date.UTC(2026, 0, 2);
  const nextWeek = Date.UTC(2026, 0, 8);

  it("archives a PR without changing the snooze or restore deadline", () => {
    // Given a PR with a snooze until tomorrow and a restore until next week
    const before = Object.freeze({
      archived: false,
      restoredUntil: nextWeek,
      snoozeUntil: tomorrow,
    });
    // When the reader archives it
    const after = applyPrUserAction(before, "archive", now);
    // Then only the archive flag changes
    expect(after).toEqual({ ...before, archived: true });
  });

  it("restores a PR for seven days without changing the snooze deadline", () => {
    // Given an archived PR with a snooze
    const before = { archived: true, restoredUntil: 0, snoozeUntil: tomorrow };
    // When the reader restores it
    const after = applyPrUserAction(before, "restore", now);
    // Then the snooze ends tomorrow and the restore ends next week
    expect(after).toEqual({ archived: false, restoredUntil: nextWeek, snoozeUntil: tomorrow });
  });

  it("snoozes a PR for one day without changing the restore deadline", () => {
    // Given a restored PR
    const before = { archived: false, restoredUntil: nextWeek, snoozeUntil: 0 };
    // When the reader snoozes it
    const after = applyPrUserAction(before, "snooze", now);
    // Then the snooze ends tomorrow and the restore lasts a week
    expect(after).toEqual({ ...before, snoozeUntil: tomorrow });
  });

  it("clears the snooze without restoring an archived PR", () => {
    // Given an archived PR with a snooze
    const before = { archived: true, restoredUntil: 0, snoozeUntil: tomorrow };
    // When the reader unsnoozes it
    const after = applyPrUserAction(before, "unsnooze", now);
    // Then only the snooze ends
    expect(after).toEqual({ ...before, snoozeUntil: 0 });
  });
});
