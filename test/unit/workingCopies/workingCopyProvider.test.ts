import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Storage } from "../../../src/server/database/storage";
import { WorkingCopies } from "../../../src/server/workingCopies/workingCopies";
import type { WorkingCopyProvider } from "../../../src/server/workingCopies/workingCopyProvider";
import type { LocalSnapshot, WorkingCopy } from "../../../src/shared/types";
import { readSnapshot } from "../../../src/server/reviews/reviewSnapshots";

describe("workingCopyProvider", () => {
  let storage: Storage;
  beforeEach(() => {
    storage = new Storage(":memory:");
    storage.db.exec(
      "INSERT INTO working_copies VALUES ('workingCopy','Project','/provider-only/project')",
    );
  });
  afterEach(async () => {
    await storage.close();
  });

  test("accepted snapshots remain readable without a provider or registration", async () => {
    // Given a capture returned by a provider whose path does not exist on this server
    const workingCopies = new WorkingCopies(storage, undefined, new CapturedProvider());
    const accepted = await workingCopies.revisionSnapshot("workingCopy", "@");
    // And the registration is subsequently removed
    await workingCopies.remove("workingCopy");

    // When the accepted capture is read back, as an agent session does, without contacting that provider
    const recovered = readSnapshot(storage.db, accepted.snapshotId!);

    // Then the immutable code and coordinates are still available
    expect(recovered).toEqual(accepted);
  });

  test("a provider cannot accept a snapshot under another working-copy identity", async () => {
    // Given a provider returning the wrong working copy
    const provider = new CapturedProvider();
    provider.workingCopyOverride = "another-workingCopy";
    const workingCopies = new WorkingCopies(storage, undefined, provider);

    // When its response is rejected
    await workingCopies.revisionSnapshot("workingCopy", "@").catch(() => {});

    // Then no capture is accepted
    expect(storage.db.query("SELECT id FROM review_snapshots").all()).toEqual([]);
  });

  test("provider failure leaves earlier captures intact", async () => {
    // Given an accepted capture followed by provider disconnection
    const provider = new CapturedProvider();
    const workingCopies = new WorkingCopies(storage, undefined, provider);
    const accepted = await workingCopies.revisionSnapshot("workingCopy", "@");
    provider.offline = true;

    // When preparation of a replacement fails
    await workingCopies.revisionSnapshot("workingCopy", "@").catch(() => {});

    // Then the previous capture remains the only accepted snapshot
    expect(storage.db.query("SELECT id FROM review_snapshots").all()).toEqual([
      { id: accepted.snapshotId },
    ]);
  });
});

/** Represent a source on another filesystem without introducing a network transport in these tests. */
class CapturedProvider implements WorkingCopyProvider {
  offline = false;
  workingCopyOverride?: string;

  /** Return immutable source data rather than executing any local JJ command. */
  async revisionSnapshot(workingCopy: WorkingCopy): Promise<LocalSnapshot> {
    if (this.offline) throw new Error("Provider offline");
    const selected = {
      commit_id: "a".repeat(40),
      change_id: "change",
      description: "Captured",
      author: { name: "Author", email: "a@example.com", timestamp: "today" },
    };
    return {
      workingCopy: { ...workingCopy, id: this.workingCopyOverride ?? workingCopy.id },
      selected,
      revisions: [selected],
      patch: "immutable diff",
    };
  }

  /** The provider contract also supports bookmark selection. */
  async bookmarkSnapshot(workingCopy: WorkingCopy): Promise<LocalSnapshot> {
    return this.revisionSnapshot(workingCopy);
  }

  /** Content capture is a separate source operation, not implicit in reading a stored snapshot. */
  async contents(): Promise<never> {
    throw new Error("Contents unavailable");
  }
}
