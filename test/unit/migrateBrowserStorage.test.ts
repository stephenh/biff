import { describe, expect, test } from "bun:test";
import { migrateBrowserStorage } from "../../src/migrateBrowserStorage";
import { MemoryStorage } from "./MemoryStorage";

describe("migrateBrowserStorage", () => {
  test("a PR draft saved under its API path moves to the PR's alias", () => {
    // Given a review draft an older release saved for one head
    const storage = new MemoryStorage();
    storage.setItem("biff:review:/api/github/pr/Acme/App/12:abc123", "draft");
    // When the page loads
    migrateBrowserStorage(storage);
    // Then the draft is under the lowercase alias, with its head suffix kept
    expect(storage.getItem("biff:review:acme/app/12:abc123")).toBe("draft");
  });

  test("a local review's key moves to its jj alias", () => {
    // Given a local comment draft keyed by its working-copy API path
    const storage = new MemoryStorage();
    const id = "a".repeat(64);
    storage.setItem(`biff-local-comment:/api/workspaces/ws1/changes/${id}:thread`, "note");
    // When the page loads
    migrateBrowserStorage(storage);
    // Then only the alias key remains
    expect(Object.fromEntries(keys(storage).map((key) => [key, storage.getItem(key)]))).toEqual({
      [`biff-local-comment:jj/ws1/${id}:thread`]: "note",
    });
  });

  test("text this release already saved wins over an older tab's copy", () => {
    // Given a draft saved under the alias
    const storage = new MemoryStorage();
    storage.setItem("biff:discussion:acme/app/12", "newer");
    // And a tab on an older release writing the same draft under its API path
    storage.setItem("biff:discussion:/api/github/pr/acme/app/12", "older");
    // When the page loads
    migrateBrowserStorage(storage);
    // Then the alias key keeps this release's text
    expect(storage.getItem("biff:discussion:acme/app/12")).toBe("newer");
  });

  test("an unsent active-time segment names its review instead of its API path", () => {
    // Given a segment an older release left in the outbox
    const storage = new MemoryStorage();
    const segment = { id: "s1", head: null, startedAt: 1, endedAt: 2 };
    storage.setItem(
      "biff-active-time:s1",
      JSON.stringify({ endpoint: "/api/github/pr/acme/app/12", segment }),
    );
    // When the page loads
    migrateBrowserStorage(storage);
    // Then flushing can send it to the same PR
    expect(JSON.parse(storage.getItem("biff-active-time:s1")!)).toEqual({
      review: { repo: "acme/app", number: 12 },
      segment,
    });
  });
});

/** Every key in `storage`, in insertion order. */
function keys(storage: Storage): string[] {
  return Array.from({ length: storage.length }, (_, index) => storage.key(index)!);
}
