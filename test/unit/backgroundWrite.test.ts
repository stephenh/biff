import { describe, expect, it } from "bun:test";
import { backgroundWrite } from "../../src/backgroundWrite";
import { backgroundSaves } from "../../src/optimisticSave";

describe("backgroundWrite", () => {
  it("shows a write as saving before it completes", async () => {
    // Given a write the server holds
    const held = Promise.withResolvers<void>();
    // When it is sent
    backgroundWrite({ id: "held", scope: "test", label: "Held", send: () => held.promise });
    // Then Activity already shows it as saving
    expect(entry("held")?.status).toEqual("saving");
    held.resolve();
  });

  it("keeps a failure in Activity", async () => {
    // Given a write the server rejects
    // When it is sent
    backgroundWrite({ id: "rejected", scope: "test", label: "Rejected", send: reject });
    await Promise.resolve();
    // Then the failure stays visible
    expect(entry("rejected")?.status).toEqual("error");
  });

  it("lets the owner undo its change when a write fails", async () => {
    // Given a write the server rejects
    let undone = false;
    // When it is sent
    backgroundWrite({
      id: "undone",
      scope: "test",
      label: "Undone",
      send: reject,
      failed: () => (undone = true),
    });
    await Promise.resolve();
    // Then the owner undid its change
    expect(undone).toEqual(true);
  });

  it("sends the same write again on Retry", async () => {
    // Given a write that fails once
    let attempts = 0;
    backgroundWrite({
      id: "retried",
      scope: "test",
      label: "Retried",
      send: async () => {
        if (++attempts === 1) throw new Error("Offline");
      },
    });
    await Promise.resolve();
    // When the reader clicks Retry
    entry("retried")!.retry();
    await Promise.resolve();
    // Then the second attempt succeeds
    expect(entry("retried")?.status).toEqual("saved");
  });

  it("replaces an earlier entry with the same ID", async () => {
    // Given a failed write
    backgroundWrite({
      id: "resubmitted",
      scope: "test",
      label: "Resubmitted",
      send: reject,
    });
    await Promise.resolve();
    // When the same write is sent again and succeeds
    backgroundWrite({
      id: "resubmitted",
      scope: "test",
      label: "Resubmitted",
      send: async () => {},
    });
    await Promise.resolve();
    // Then one saved entry remains
    expect(backgroundSaves.getSnapshot().filter((save) => save.id === "resubmitted")).toMatchObject(
      [{ status: "saved" }],
    );
  });

  it("retires a failure that a later acknowledged write fulfilled", async () => {
    // Given a failed review submission
    backgroundWrite({
      id: "covered",
      scope: "test",
      label: "Covered",
      send: reject,
    });
    await Promise.resolve();
    // When a later review covers it
    backgroundSaves.acknowledgeFailed("covered");
    // Then it no longer asks for attention
    expect(entry("covered")?.status).toEqual("saved");
  });
});

/** The Activity entry with this ID. */
function entry(id: string) {
  return backgroundSaves.getSnapshot().find((save) => save.id === id);
}

/** A write the server rejects. */
async function reject(): Promise<void> {
  throw new Error("Offline");
}
