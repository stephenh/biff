import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Storage } from "../../../src/server/database/storage";
import { WorkingCopies } from "../../../src/server/workingCopies/workingCopies";
import type { WorkingCopyProvider } from "../../../src/server/workingCopies/workingCopyProvider";
import type { LocalSnapshot, WorkingCopy } from "../../../src/shared/workingCopies/workingCopies";
import { AgentSessions } from "../../../src/server/agentSessions/agentSessions";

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

  test("an agent session's snapshot stays readable without a provider or registration", async () => {
    // Given a capture returned by a provider whose path does not exist on this server
    const workingCopies = new WorkingCopies(storage, undefined, new CapturedProvider());
    const captured = await workingCopies.revisionSnapshot("workingCopy", "@");
    // And an agent session that shows it
    const sessions = new AgentSessions(storage);
    const session = await sessions.start(captured, "conversation");
    // And the registration is subsequently removed
    await workingCopies.remove("workingCopy");

    // When the session is read, without contacting that provider
    const recovered = await sessions.get(session.id);

    // Then the immutable code and coordinates are still available
    expect(recovered.snapshot).toEqual(session.snapshot);
  });

  test("a provider cannot answer for another working-copy identity", async () => {
    // Given a provider returning the wrong working copy
    const provider = new CapturedProvider();
    provider.workingCopyOverride = "another-workingCopy";
    const workingCopies = new WorkingCopies(storage, undefined, provider);

    // When its snapshot is loaded
    const loaded = workingCopies.revisionSnapshot("workingCopy", "@");

    // Then the snapshot is rejected
    await expect(loaded).rejects.toThrow("Snapshot belongs to another working copy.");
  });
});

/** Represent a source on another filesystem without introducing a network transport in these tests. */
class CapturedProvider implements WorkingCopyProvider {
  workingCopyOverride?: string;

  /** Return immutable source data rather than executing any local JJ command. */
  async revisionSnapshot(workingCopy: WorkingCopy): Promise<LocalSnapshot> {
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
