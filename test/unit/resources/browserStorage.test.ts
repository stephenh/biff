import { describe, expect, test } from "bun:test";
import { MemoryStorage } from "../../support/MemoryStorage";
import { isJsonObject, readJson, writeJson } from "../../../src/client/resources/browserStorage";

describe("browserStorage", () => {
  test("a saved value reads back when the check accepts it", () => {
    // Given a value saved as JSON
    const storage = new MemoryStorage();
    writeJson("biff:test", { line: 12 }, storage);
    // When it is read with a check that accepts objects
    const value = readJson("biff:test", isJsonObject, storage);
    // Then the saved value comes back
    expect(value).toEqual({ line: 12 });
  });

  test("a value that doesn't parse reads as undefined", () => {
    // Given a key that holds text that isn't JSON
    const storage = new MemoryStorage();
    storage.setItem("biff:test", "{not json");
    // When it is read
    const value = readJson("biff:test", isJsonObject, storage);
    // Then there is no value
    expect(value).toBeUndefined();
  });

  test("a value the check rejects reads as undefined", () => {
    // Given an array saved where an object belongs
    const storage = new MemoryStorage();
    writeJson("biff:test", [1, 2], storage);
    // When it is read with a check that accepts only objects
    const value = readJson("biff:test", isJsonObject, storage);
    // Then there is no value
    expect(value).toBeUndefined();
  });

  test("writing undefined removes the key", () => {
    // Given a saved value
    const storage = new MemoryStorage();
    writeJson("biff:test", { line: 12 }, storage);
    // When undefined is written over it
    writeJson("biff:test", undefined, storage);
    // Then the key is gone
    expect(storage.getItem("biff:test")).toBeNull();
  });

  test("a write the browser refuses returns false", () => {
    // Given storage that is full
    const storage = new MemoryStorage();
    storage.setItem = () => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    };
    // When a value is written
    const saved = writeJson("biff:test", { line: 12 }, storage);
    // Then the write reports that it failed
    expect(saved).toBe(false);
  });
});
