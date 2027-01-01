import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createApi } from "../../../src/server/daemon/api";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { Storage as BiffStorage } from "../../../src/server/database/storage";
import {
  summarizeActiveTime,
  type ActiveTimeSegment,
} from "../../../src/shared/reviews/reviewActiveTime";
import {
  ActiveTimeTracker,
  flushActiveTime,
  idleGraceMs,
  idleMs,
  saveActiveTime,
} from "../../../src/client/reviews/activeTimeTracker";
import { MemoryStorage } from "../../support/MemoryStorage";
import { createCaller } from "../../../src/server/trpc/router";
import { testServices } from "../../support/testServices";

describe("reviewActiveTime", () => {
  const pr = { repo: "example/repo", number: 1 };
  let storage: BiffStorage;
  let services: Services;
  const ref = { repo: "example/repo", number: 1 };
  let api: ReturnType<typeof createApi>;
  let caller: ReturnType<typeof createCaller>;

  beforeEach(() => {
    storage = new BiffStorage(":memory:");
    services = testServices(storage);
    api = createApi(services);
    // Procedures validate input exactly as over HTTP; the outbox tests below still go through fetch.
    caller = createCaller(services);
  });
  afterEach(async () => {
    await stopServices(services);
  });

  it("credits reading time between input and a heartbeat inside the idle window", () => {
    // Given input on a focused review
    const tracker = new ActiveTimeTracker(() => "segment");
    tracker.input(1_000, "head");
    // When a heartbeat arrives 90 seconds later without further input
    tracker.tick(91_000);
    // Then the reading time is credited
    expect(tracker.take()).toEqual([
      { id: "segment", head: "head", startedAt: 1_000, endedAt: 91_000 },
    ]);
  });

  it("ends an idle segment at the last input plus the grace period", () => {
    // Given input on a focused review
    const tracker = new ActiveTimeTracker(() => "segment");
    tracker.input(1_000, "head");
    // When the next heartbeat arrives after the idle timeout
    tracker.tick(1_000 + idleMs + 30_000);
    // Then only the grace period after the last input counts
    expect(tracker.take()).toEqual([
      { id: "segment", head: "head", startedAt: 1_000, endedAt: 1_000 + idleGraceMs },
    ]);
  });

  it("starts a new segment when the displayed head changes", () => {
    // Given input on the first revision
    let next = 0;
    const tracker = new ActiveTimeTracker(() => `segment-${next++}`);
    tracker.input(1_000, "first");
    // When input arrives for a reloaded comparison
    tracker.input(5_000, "second");
    // Then each revision has its own segment
    expect(tracker.take()).toEqual([
      { id: "segment-0", head: "first", startedAt: 1_000, endedAt: 5_000 },
      { id: "segment-1", head: "second", startedAt: 5_000, endedAt: 5_000 },
    ]);
  });

  it("counts overlapping segments once", () => {
    // Given two segments that overlap by five seconds
    const segments = [segment("a", 0, 10_000), segment("b", 5_000, 20_000)];
    // When they are summarized
    const summary = summarizeActiveTime(segments);
    // Then the overlap is not double counted
    expect(summary.totalMs).toBe(20_000);
  });

  it("extends a resent segment instead of adding another", async () => {
    // Given a recorded segment
    const now = Date.now();
    await caller.review.recordActiveTime({
      review: ref,
      segments: [segment("a", now - 60_000, now - 30_000)],
    });
    // When a heartbeat resends it with a later end
    const summary = await caller.review.recordActiveTime({
      review: ref,
      segments: [segment("a", now - 60_000, now)],
    });
    // Then the one segment covers the whole minute
    expect(summary.totalMs).toBe(60_000);
  });

  it("does not let a stale resend shrink a segment", async () => {
    // Given a segment already extended to a minute
    const now = Date.now();
    await caller.review.recordActiveTime({
      review: ref,
      segments: [segment("a", now - 60_000, now)],
    });
    // When an older request for the same segment arrives late
    await caller.review.recordActiveTime({
      review: ref,
      segments: [segment("a", now - 60_000, now - 30_000)],
    });
    // Then the later end is kept
    expect((await caller.review.activeTime({ review: ref })).totalMs).toBe(60_000);
  });

  it("reads time for an unseen PR without allocating a review", async () => {
    // Given a PR that was never opened
    // When its active time is read
    await caller.review.activeTime({ review: ref });
    // Then no review exists
    expect(storage.db.query("SELECT count(*) AS count FROM reviews").get()).toEqual({ count: 0 });
  });

  it("rejects a segment that ends before it starts", async () => {
    // Given a malformed segment
    const now = Date.now();
    // When it is posted
    const posting = caller.review.recordActiveTime({
      review: ref,
      segments: [segment("a", now, now - 1)],
    });
    // Then the server refuses it
    await expect(posting).rejects.toThrow("Invalid active time range");
  });

  it("flushes saved segments and clears acknowledged outbox entries", async () => {
    // Given a segment saved in the browser outbox
    const outbox = new MemoryStorage();
    const now = Date.now();
    saveActiveTime(pr, [segment("a", now - 60_000, now)], outbox);
    // And browser globals routed to the real API
    const restore = browserGlobals(api);

    try {
      // When the outbox is flushed
      await flushActiveTime(outbox, now);
      // Then the server acknowledged it and the outbox is empty
      expect(outbox.length).toBe(0);
    } finally {
      restore();
    }
  });

  it("saves a review's entire backlog even when it takes several requests", async () => {
    // Given a backlog that exceeds the server's limit per request
    const outbox = new MemoryStorage();
    const segments = Array.from({ length: 101 }, (_, i) => segment(String(i), i + 1, i + 2));
    saveActiveTime(pr, segments, outbox);
    const restore = browserGlobals(api);
    try {
      // When the browser flushes the backlog
      await flushActiveTime(outbox, 200);
      // Then the server credits every segment and the browser clears the backlog
      expect((await caller.review.activeTime({ review: pr })).totalMs).toBe(101);
      expect(outbox.length).toBe(0);
    } finally {
      restore();
    }
  });

  it("retries a failed batch and keeps time added during a successful request", async () => {
    // Given a full batch and one segment whose end precedes its start
    const outbox = new MemoryStorage();
    const segments = Array.from({ length: 100 }, (_, i) => segment(String(i), i + 1, i + 2));
    saveActiveTime(pr, [...segments, segment("late", 110, 109)], outbox);
    const restore = browserGlobals(api);
    try {
      // When a heartbeat extends the last valid segment while the browser saves it
      const saving = flushActiveTime(outbox, 200);
      saveActiveTime(pr, [segment("99", 100, 110)], outbox);
      await saving;
      // Then only the extended segment and the failed batch remain for retry
      expect(outbox.length).toBe(2);
      expect((await caller.review.activeTime({ review: pr })).totalMs).toBe(100);
      saveActiveTime(pr, [segment("late", 110, 120)], outbox);
      await flushActiveTime(outbox, 200);
      expect((await caller.review.activeTime({ review: pr })).totalMs).toBe(119);
      expect(outbox.length).toBe(0);
    } finally {
      restore();
    }
  });

  it("flushes segments that the server records for the review", async () => {
    // Given a segment saved in the browser outbox
    const outbox = new MemoryStorage();
    const now = Date.now();
    saveActiveTime(pr, [segment("a", now - 60_000, now)], outbox);
    // And browser globals routed to the real API
    const restore = browserGlobals(api);

    try {
      // When the outbox is flushed
      await flushActiveTime(outbox, now);
      // Then the review has that minute of active time
      expect((await caller.review.activeTime({ review: ref })).totalMs).toBe(60_000);
    } finally {
      restore();
    }
  });
});

/** Build a segment on one head. */
function segment(id: string, startedAt: number, endedAt: number): ActiveTimeSegment {
  return { id, head: "head", startedAt, endedAt };
}

/** Route relative browser fetches into the API and give notifyResource a window to dispatch on. */
function browserGlobals(api: ReturnType<typeof createApi>): () => void {
  const fetch = globalThis.fetch;
  const hadWindow = "window" in globalThis;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    api(
      new Request(new URL(String(input), "http://127.0.0.1:4567"), init),
    )) as typeof globalThis.fetch;
  if (!hadWindow) Object.assign(globalThis, { window: new EventTarget() });
  return () => {
    globalThis.fetch = fetch;
    if (!hadWindow) delete (globalThis as { window?: unknown }).window;
  };
}
