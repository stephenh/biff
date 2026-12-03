import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createApi } from "../server/api";
import { GitHub } from "../server/github";
import { Storage } from "../server/storage";
import { Workspaces } from "../server/workspaces";
import type { StackPullRequest } from "../server/prStack";

describe("trpc", () => {
  let storage: Storage;
  let api: ReturnType<typeof createApi>;
  const origin = "http://127.0.0.1:4567";

  beforeEach(() => {
    storage = new Storage();
    api = createApi({ workspaces: new Workspaces(storage), github: new GitHub(githubFixture) });
  });
  afterEach(async () => { await storage.close(); });

  test("pr.stack answers through the tRPC endpoint", async () => {
    // Given PR 12 stacked on PR 11
    // When the browser asks for PR 12's stack
    const response = await api(new Request(`${origin}/api/trpc/pr.stack?input=${encodeURIComponent(JSON.stringify({ repo: "example/project", number: 12 }))}`));

    // Then the position comes back in tRPC's result envelope
    expect(await response.json()).toEqual({ result: { data: { position: 2, total: 2, pulls: [{ number: 11, title: "Base change" }, { number: 12, title: "Top change" }] } } });
  });

  test("invalid procedure input reports one readable line per problem", async () => {
    // Given a PR number that is not positive
    const input = encodeURIComponent(JSON.stringify({ repo: "example/project", number: 0 }));

    // When the browser asks for its stack
    const response = await api(new Request(`${origin}/api/trpc/pr.stack?input=${input}`));

    // Then the error message is ArkType's line rather than serialized issues
    expect((await response.json()).error.message).toEqual("number must be positive");
  });

  test("a domain rejection answers 400 with its message, like the hand-written routes", async () => {
    // Given review storage and an active-time segment that ends before it starts
    const now = Date.now();
    api = createApi({ storage, workspaces: new Workspaces(storage), github: new GitHub(githubFixture) });
    const body = JSON.stringify({ repo: "example/project", number: 12, segments: [{ id: "a", head: null, startedAt: now, endedAt: now - 1 }] });

    // When the browser records it
    const response = await api(new Request(`${origin}/api/trpc/review.recordActiveTime`, { method: "POST", headers: { "Content-Type": "application/json" }, body }));

    // Then the domain's message comes back as a client error rather than a server failure
    expect(response.status).toEqual(400);
    expect((await response.json()).error.message).toEqual("Invalid active time range");
  });

  test("tRPC procedures keep the API's cross-origin protection", async () => {
    // Given a request from another site
    const request = new Request(`${origin}/api/trpc/pr.stack?input=${encodeURIComponent(JSON.stringify({ repo: "example/project", number: 12 }))}`, { headers: { Origin: "https://evil.example" } });

    // When it reaches the API
    const response = await api(request);

    // Then it is rejected before any procedure runs
    expect(response.status).toEqual(403);
  });
});

/** Serve GitHub's open-PR list, where PR 12's base branch is PR 11's head branch. */
async function githubFixture(args: string[]): Promise<string> {
  if (!args[2]?.startsWith("repos/example/project/pulls?state=open")) throw new Error(`Unexpected GitHub request: ${args.join(" ")}`);
  const repo = { full_name: "example/project" };
  const pulls: StackPullRequest[] = [
    { number: 11, title: "Base change", base: { ref: "main", repo }, head: { ref: "base-change", repo } },
    { number: 12, title: "Top change", base: { ref: "base-change", repo }, head: { ref: "top-change", repo } },
  ];
  return JSON.stringify([pulls]);
}
