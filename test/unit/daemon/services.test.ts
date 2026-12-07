import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createApi } from "../../../src/server/daemon/api";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { Storage } from "../../../src/server/database/storage";
import { createCaller } from "../../../src/server/trpc/router";
import type { LocalSnapshot } from "../../../src/shared/workingCopies/workingCopies";
import { testServices } from "../../support/testServices";

describe("services", () => {
  let services: Services;
  let stopped: Promise<void> | undefined;
  beforeEach(() => {
    services = testServices(new Storage(":memory:"));
    stopped = undefined;
  });
  afterEach(async () => {
    await (stopped ?? stopServices(services));
  });

  test("stopping closes a live discussion stream without ending the subscription", async () => {
    // Given a browser following a PR's discussion over server-sent events
    const input = encodeURIComponent(
      JSON.stringify({ review: { repo: "example/project", number: 12 } }),
    );
    const response = await createApi(services)(
      new Request(`http://127.0.0.1:4567/api/trpc/review.discussionUpdates?input=${input}`, {
        headers: { Accept: "text/event-stream" },
      }),
    );
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    // And it has received the whole first event, which ends with a blank line
    let received = "";
    while (!received.includes('\ndata: {"version"') || !received.endsWith("\n\n"))
      received += (await reader.read()).value;

    // When the daemon stops
    stopped = stopServices(services);
    const rest = Promise.race([remaining(reader), Bun.sleep(2000).then(() => "still open")]);

    // Then the stream ends with no "return" event, so the browser reconnects to the next daemon
    expect(await rest).toEqual("");
  });

  test("stopping answers an agent's long poll with its session", async () => {
    // Given an agent waiting for feedback that hasn't come
    const session = await services.agentSessions.start(snapshot(), "conversation");
    const waiting = createCaller(services).agentSessions.wait({ id: session.id });

    // When the daemon stops
    stopped = stopServices(services);
    const answer = await Promise.race([waiting, Bun.sleep(2000).then(() => "still waiting")]);

    // Then the agent gets its session at once, as when a long poll times out
    expect(answer).toMatchObject({ id: session.id });
  });
});

/** Read the rest of a stream until it ends. */
async function remaining(reader: ReadableStreamDefaultReader<string>): Promise<string> {
  let text = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
    text += chunk.value;
  return text;
}

/** A local review of one commit in a working copy, as an agent session starts with. */
function snapshot(): LocalSnapshot {
  const selected = {
    commit_id: "a".repeat(40),
    change_id: "change",
    description: "Review",
    author: { name: "Author", email: "author@example.com", timestamp: "2026-10-26T00:00:00Z" },
  };
  return {
    workingCopy: { id: "workingCopy", name: "Project", path: "/project" },
    selected,
    revisions: [selected],
    patch: "",
  };
}
