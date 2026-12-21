import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { GhCommand, writeOutcomeUnknown } from "../../../src/server/github/ghCommand";
import type { CommandOptions } from "../../../src/server/daemon/commands";

describe("ghCommand", () => {
  let delays: number[];
  beforeEach(() => {
    // Record retry delays instead of waiting seconds for them.
    delays = [];
    spyOn(Bun, "sleep").mockImplementation(async (delay) => {
      delays.push(Number(delay));
    });
    spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    mock.restore();
  });

  test("a dropped connection retries at once over HTTP/1.1, then a 5xx backs off", async () => {
    // Given a dropped connection, then a gateway failure, then success
    const run = scripted([
      new Error("stream error: stream ID 1; CANCEL; received from peer"),
      new Error("gh: HTTP 502"),
      "ok",
    ]);
    // When reading
    await new GhCommand(run.command).read(["gh", "api", "user"]);
    // Then the first retry turned off HTTP/2 without waiting, and the second waited once
    expect(run.calls.map((call) => [call.http1, call.delaysBefore])).toEqual([
      [false, 0],
      [true, 0],
      [true, 1],
    ]);
  });

  test("5xx failures wait about 1s and then 2s, plus jitter", async () => {
    // Given GitHub fails every attempt with a gateway error
    const run = scripted([502, 502, 502].map((status) => new Error(`gh: HTTP ${status}`)));
    // When reading
    await new GhCommand(run.command).read(["gh", "api", "user"]).catch(() => undefined);
    // Then each delay's whole seconds are 1 and then 2, and the jitter stays under 250 ms
    expect(delays.map((delay) => [Math.floor(delay / 1000), delay % 1000 < 250])).toEqual([
      [1, true],
      [2, true],
    ]);
  });

  test("a read gives up after three attempts and names the operation", async () => {
    // Given GitHub fails every attempt with a gateway error
    const run = scripted([502, 503, 504, 500].map((status) => new Error(`gh: HTTP ${status}`)));
    // When reading
    const result = new GhCommand(run.command).read(["gh", "api", "user"], "Read the viewer");
    // Then the third failure is the one reported
    await expect(result).rejects.toThrow("Read the viewer: gh: HTTP 504");
  });

  test("a second dropped connection reports the interrupted connection", async () => {
    // Given two dropped connections in a row
    const dropped = new Error("stream error: stream ID 1; CANCEL; received from peer");
    const run = scripted([dropped, dropped, "ok"]);
    // When reading
    const result = new GhCommand(run.command).read(["gh", "api", "user"]);
    // Then the error says notes are safe rather than showing gh's transport output
    await expect(result).rejects.toThrow(
      "GitHub connection was interrupted. Your saved notes are safe; retry to check GitHub.",
    );
  });

  test("pages flattens every slurped page into one list", async () => {
    // Given an endpoint whose list spans two pages
    const run = scripted([JSON.stringify([[{ id: 1 }, { id: 2 }], [{ id: 3 }]])]);
    // When reading every page
    const items = await new GhCommand(run.command).pages("repos/acme/app/pulls?state=open");
    // Then the items arrive as one list
    expect(items).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  test("pages adds per_page to an endpoint that already has a query string", async () => {
    // Given an endpoint with a query string
    const run = scripted([JSON.stringify([[]])]);
    // When reading every page
    await new GhCommand(run.command).pages("repos/acme/app/pulls?state=open");
    // Then gh follows every page of 100
    expect(run.calls[0]!.args).toEqual([
      "gh",
      "api",
      "repos/acme/app/pulls?state=open&per_page=100",
      "--paginate",
      "--slurp",
    ]);
  });

  test("graphql sends raw fields with -f and typed fields with -F", async () => {
    // Given a query scoped to one PR
    const run = scripted([JSON.stringify({ data: {} })]);
    // When running it
    await new GhCommand(run.command).graphql("query { viewer { login } }", {
      fields: { owner: "acme", name: "app" },
      typed: { number: 12 },
    });
    // Then gh receives the query, then each variable
    expect(run.calls[0]!.args).toEqual([
      "gh",
      "api",
      "graphql",
      "-f",
      "query=query { viewer { login } }",
      "-f",
      "owner=acme",
      "-f",
      "name=app",
      "-F",
      "number=12",
    ]);
  });

  test("graphqlPages throws GraphQL errors from a later page", async () => {
    // Given a first page of data and a second page that GitHub answered with errors
    const run = scripted([
      JSON.stringify([
        { data: { nodes: [1] } },
        { data: null, errors: [{ message: "Something went wrong" }, { message: "Timeout" }] },
      ]),
    ]);
    // When reading every page
    const result = new GhCommand(run.command).graphqlPages("query { nodes }");
    // Then the second page's errors fail the read
    await expect(result).rejects.toThrow("Something went wrong; Timeout");
  });

  test("graphqlPages names its operation after three failed attempts", async () => {
    // Given GitHub fails every attempt with a gateway error
    const run = scripted([
      new Error("gh: HTTP 502"),
      new Error("gh: HTTP 502"),
      new Error("gh: HTTP 502"),
    ]);
    // When reading every page
    const result = new GhCommand(run.command).graphqlPages("query { nodes }", {}, "Read nodes");
    // Then the error names the operation
    await expect(result).rejects.toThrow("Read nodes: gh: HTTP 502");
  });

  test("a write is not retried after a 5xx", async () => {
    // Given GitHub may have accepted a comment before its gateway failed
    const run = scripted([new Error("gh: HTTP 502"), "{}"]);
    // When publishing
    await new GhCommand(run.command)
      .write("repos/acme/app/issues/12/comments", { body: "Hi" })
      .catch(() => undefined);
    // Then gh ran once
    expect(run.calls.length).toEqual(1);
  });

  test("a mutation is not retried after a dropped connection", async () => {
    // Given GitHub may have resolved a thread before the connection dropped
    const run = scripted([
      new Error("stream error: stream ID 1; CANCEL; received from peer"),
      "{}",
    ]);
    // When resolving
    await new GhCommand(run.command)
      .mutate("mutation { resolveReviewThread }", { fields: { threadId: "T1" } })
      .catch(() => undefined);
    // Then gh ran once
    expect(run.calls.length).toEqual(1);
  });

  test("a write without a body sends no stdin and accepts GitHub's empty answer", async () => {
    // Given GitHub answers a DELETE with an empty 204
    const run = scripted([""]);
    // When deleting a comment
    const answer = await new GhCommand(run.command).write(
      "repos/acme/app/pulls/comments/7",
      undefined,
      "DELETE",
    );
    // Then there is no answer to read
    expect(answer).toEqual(undefined);
  });

  test("a timeout reading the PR head leaves the comment safe to post", async () => {
    // Given the PR metadata request times out before Biff can send the comment
    const run = scripted([new Error("gh timed out after 60 seconds")]);
    // When publication checks the failed request
    const result = new GhCommand(run.command)
      .get("repos/acme/app/pulls/12")
      .catch(writeOutcomeUnknown);
    // Then the reader can retry without a publication receipt
    await expect(result).resolves.toEqual(false);
  });

  /**
   * A `RunCommand` that answers each call with the next scripted output, or throws the next error.
   *
   * Each call records its args, whether it forced HTTP/1.1, and how many retry delays came before it.
   */
  function scripted(outputs: (string | Error)[]) {
    const calls: { args: string[]; http1: boolean; delaysBefore: number }[] = [];
    async function command(args: string[], options?: CommandOptions): Promise<string> {
      calls.push({
        args,
        http1: options?.env?.GODEBUG?.split(",").includes("http2client=0") ?? false,
        delaysBefore: delays.length,
      });
      const output = outputs[calls.length - 1];
      if (output === undefined) throw new Error("Unexpected extra gh call");
      if (output instanceof Error) throw output;
      return output;
    }
    return { command, calls };
  }
});
