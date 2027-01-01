import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { discussionUpdates } from "../../../src/server/reviews/reviewThreadActions";
import { updateDiscussion } from "../../../src/server/reviews/reviewThreads";
import { Storage } from "../../../src/server/database/storage";
import type { Discussion } from "../../../src/shared/reviews/reviewThreads";
import { newReviewThread } from "../../support/reviewThreads";

describe("discussionUpdates", () => {
  const scope = "example/repo/1";
  let storage: Storage;
  let stop: AbortController;
  beforeEach(() => {
    storage = new Storage(":memory:");
    stop = new AbortController();
  });
  afterEach(async () => {
    stop.abort();
    await storage.close();
  });

  test("a follower receives the current discussion, then each change", async () => {
    // Given a reader following an empty discussion
    const updates = discussionUpdates(storage, scope, stop.signal);
    await updates.next();

    // When another tab adds a thread
    const next = updates.next();
    await updateDiscussion(storage, scope, (discussion) => {
      discussion.threads.push(
        newReviewThread({ id: "added", body: "Original", humanChangeVersion: 1 }),
      );
    });

    // Then the follower receives the discussion with that thread
    const discussion: Discussion = (await next).value;
    expect(discussion.threads.map((entry) => entry.id)).toEqual(["added"]);
  });

  test("leaving the review ends the stream", async () => {
    // Given a reader waiting for the next change
    const updates = discussionUpdates(storage, scope, stop.signal);
    await updates.next();
    const next = updates.next();

    // When the browser disconnects
    stop.abort();

    // Then the stream finishes instead of waiting forever
    expect((await next).done).toEqual(true);
  });
});
