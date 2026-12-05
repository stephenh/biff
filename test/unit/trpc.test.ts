import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createApi } from "../../server/api";
import { GitHub } from "../../server/github";
import { readDiscussion } from "../../server/discussionThreads";
import { Storage } from "../../server/storage";
import { Workspaces } from "../../server/workspaces";
import type { StackPullRequest } from "../../server/prStack";

describe("trpc", () => {
  let storage: Storage;
  let api: ReturnType<typeof createApi>;
  const origin = "http://127.0.0.1:4567";

  beforeEach(() => {
    storage = new Storage();
    api = createApi({
      workspaces: new Workspaces(storage),
      github: new GitHub(githubFixture, storage),
      storage,
    });
  });
  afterEach(async () => {
    await storage.close();
  });

  test("pr.stack answers through the tRPC endpoint", async () => {
    // Given PR 12 stacked on PR 11
    // When the browser asks for PR 12's stack
    const response = await api(
      new Request(
        `${origin}/api/trpc/pr.stack?input=${encodeURIComponent(JSON.stringify({ pr: { repo: "example/project", number: 12 } }))}`,
      ),
    );

    // Then the position comes back in tRPC's result envelope
    expect(await response.json()).toEqual({
      result: {
        data: {
          position: 2,
          total: 2,
          pulls: [
            { number: 11, title: "Base change" },
            { number: 12, title: "Top change" },
          ],
        },
      },
    });
  });

  test("invalid procedure input reports one readable line per problem", async () => {
    // Given a PR number that is not positive
    const input = encodeURIComponent(
      JSON.stringify({ pr: { repo: "example/project", number: 0 } }),
    );

    // When the browser asks for its stack
    const response = await api(new Request(`${origin}/api/trpc/pr.stack?input=${input}`));

    // Then the error message is ArkType's line rather than serialized issues
    expect((await response.json()).error.message).toEqual("pr.number must be positive");
  });

  test("a domain rejection answers 400 with its message, like the hand-written routes", async () => {
    // Given review storage and an active-time segment that ends before it starts
    const now = Date.now();
    api = createApi({
      storage,
      workspaces: new Workspaces(storage),
      github: new GitHub(githubFixture, storage),
    });
    const body = JSON.stringify({
      review: { repo: "example/project", number: 12 },
      segments: [{ id: "a", head: null, startedAt: now, endedAt: now - 1 }],
    });

    // When the browser records it
    const response = await api(
      new Request(`${origin}/api/trpc/review.recordActiveTime`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      }),
    );

    // Then the domain's message comes back as a client error rather than a server failure
    expect(response.status).toEqual(400);
    expect((await response.json()).error.message).toEqual("Invalid active time range");
  });

  test("tRPC procedures keep the API's cross-origin protection", async () => {
    // Given a request from another site
    const request = new Request(
      `${origin}/api/trpc/pr.stack?input=${encodeURIComponent(JSON.stringify({ pr: { repo: "example/project", number: 12 } }))}`,
      { headers: { Origin: "https://evil.example" } },
    );

    // When it reaches the API
    const response = await api(request);

    // Then it is rejected before any procedure runs
    expect(response.status).toEqual(403);
  });

  test("a subscription streams the discussion as server-sent events", async () => {
    // Given a PR with review storage
    const api = createApi({
      workspaces: new Workspaces(storage),
      github: new GitHub(githubFixture, storage),
      storage,
    });
    const input = encodeURIComponent(
      JSON.stringify({ review: { repo: "example/project", number: 12 } }),
    );

    // When the browser follows its discussion
    const response = await api(
      new Request(`${origin}/api/trpc/review.discussionUpdates?input=${input}`, {
        headers: { Accept: "text/event-stream" },
      }),
    );
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let received = "";
    while (!received.includes('\ndata: {"identity"')) received += (await reader.read()).value;
    await reader.cancel();

    // Then the stream announces the connection, with its reconnect policy, and sends the current discussion
    const lines = received
      .split("\n")
      .filter((line) => line.startsWith("event:") || line.startsWith("data:"));
    expect(lines.slice(0, 3)).toEqual([
      "event: connected",
      'data: {"reconnectAfterInactivityMs":30000}',
      `data: ${JSON.stringify(await readDiscussion(storage, "example/project/12"))}`,
    ]);
  });

  test("a review merged away mid-request answers a conflict to reload", async () => {
    // Given a PR review that is merged into a local bookmark's review after the procedure looks up its ID
    const now = Date.now();
    const serialize = storage.serialize.bind(storage);
    let reviewWrites = 0;
    storage.serialize = (key, task) =>
      serialize(key, async () => {
        // The first "review" task is the lookup; a merge commits before the second, the write, as mergeReviews would.
        if (key === "review" && ++reviewWrites === 2) {
          storage.db.exec("DELETE FROM review_aliases; DELETE FROM reviews;");
        }
        return task();
      });
    const body = JSON.stringify({
      review: { repo: "example/project", number: 12 },
      segments: [{ id: "a", head: null, startedAt: now - 1000, endedAt: now }],
    });

    // When the browser records active time
    const response = await api(
      new Request(`${origin}/api/trpc/review.recordActiveTime`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      }),
    );

    // Then it is told to reload rather than shown a foreign-key failure
    expect((await response.json()).error).toMatchObject({
      message: "This review was merged into another one. Reload to continue.",
      data: { code: "CONFLICT" },
    });
  });
});

/** Serve GitHub's open-PR list, where PR 12's base branch is PR 11's head branch. */
async function githubFixture(args: string[]): Promise<string> {
  if (!args[2]?.startsWith("repos/example/project/pulls?state=open"))
    throw new Error(`Unexpected GitHub request: ${args.join(" ")}`);
  const repo = { full_name: "example/project" };
  const pulls: StackPullRequest[] = [
    {
      number: 11,
      title: "Base change",
      base: { ref: "main", repo },
      head: { ref: "base-change", repo },
    },
    {
      number: 12,
      title: "Top change",
      base: { ref: "base-change", repo },
      head: { ref: "top-change", repo },
    },
  ];
  return JSON.stringify([pulls]);
}
