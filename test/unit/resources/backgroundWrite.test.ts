import { describe, expect, it } from "bun:test";
import { backgroundWrite } from "../../../src/client/resources/backgroundWrite";
import { activities } from "../../../src/client/resources/activity";

describe("backgroundWrite", () => {
  it("shows a write as saving before it completes", async () => {
    // Given a write the server holds
    const held = Promise.withResolvers<void>();
    // When it is sent
    backgroundWrite({ id: "held", activityKey: "test", label: "Held", send: () => held.promise });
    // Then Activity already shows it as saving
    expect(entry("held")?.status).toEqual("saving");
    held.resolve();
  });

  it("keeps a failure in Activity", async () => {
    // Given a write the server rejects
    // When it is sent
    backgroundWrite({ id: "rejected", activityKey: "test", label: "Rejected", send: reject });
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
      activityKey: "test",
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
      activityKey: "test",
      label: "Retried",
      send: async () => {
        if (++attempts === 1) throw new Error("Offline");
      },
    });
    await Promise.resolve();
    // When the reader clicks Retry
    entry("retried")!.retry!();
    await Promise.resolve();
    // Then the second attempt succeeds
    expect(entry("retried")?.status).toEqual("saved");
  });

  it("replaces an earlier entry with the same ID", async () => {
    // Given a failed write
    backgroundWrite({
      id: "resubmitted",
      activityKey: "test",
      label: "Resubmitted",
      send: reject,
    });
    await Promise.resolve();
    // When the same write is sent again and succeeds
    backgroundWrite({
      id: "resubmitted",
      activityKey: "test",
      label: "Resubmitted",
      send: async () => {},
    });
    await Promise.resolve();
    // Then one saved entry remains
    expect(activities.getSnapshot().filter((save) => save.id === "resubmitted")).toMatchObject([
      { status: "saved" },
    ]);
  });

  it("a late rejection cannot clear Retry for a newer post under the same ID", async () => {
    // Given a post whose failure would remove its deleted draft from Activity
    const held = Promise.withResolvers<void>();
    const id = "recovered-edit";
    backgroundWrite({
      id,
      activityKey: "test",
      label: "Original",
      send: () => held.promise,
      failed: () => activities.remove(id),
    });
    // And a later edit already failed under the same ID
    backgroundWrite({ id, activityKey: "test", label: "Edit", send: reject });
    await Promise.resolve();
    // When the original post fails
    held.reject(new Error("Offline"));
    await Promise.resolve();
    // Then Activity still offers Retry for the edit
    expect(entry(id)).toMatchObject({
      label: "Edit",
      status: "error",
      retry: expect.any(Function),
    });
  });
});

/** The Activity entry with this ID. */
function entry(id: string) {
  return activities.getSnapshot().find((save) => save.id === id);
}

/** A write the server rejects. */
async function reject(): Promise<void> {
  throw new Error("Offline");
}
