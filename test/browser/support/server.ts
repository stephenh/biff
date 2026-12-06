import { test as base, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createTRPCClient, httpLink, type TRPCClient } from "@trpc/client";
import type { AppRouter } from "../../../src/server/trpc/router";
import type { TestRouter } from "../../support/testRouter";

/** One worker's Biff server: its origin, the real API, and the test-only procedures over its fakes. */
export interface Biff {
  origin: string;
  /** The same procedures the browser calls, for arranging state and checking what the server saved. */
  api: TRPCClient<AppRouter>;
  /** Create, read, update or delete one fake thing at a time, such as a working copy. */
  fakes: TRPCClient<TestRouter>;
}

/**
 * Playwright's `test`, with a real Biff server behind every page.
 *
 * Each worker starts `test/support/browserServer.ts` once, on its own port, and pages load the
 * built app from it. Before each test, the server drops its database and fakes, so a test only
 * sees what its own `// Given` section creates.
 */
export const test = base.extend<{ freshServer: void }, { biff: Biff }>({
  biff: [
    // Playwright reads a fixture's dependencies from its destructured first parameter; this has none.
    // oxlint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const child = spawn("bun", [resolve(import.meta.dirname, "../../support/browserServer.ts")], {
        stdio: ["pipe", "pipe", "inherit"],
      });
      const origin = await listeningOrigin(child.stdout!);
      await use({
        origin,
        api: createTRPCClient<AppRouter>({ links: [httpLink({ url: `${origin}/api/trpc` })] }),
        fakes: createTRPCClient<TestRouter>({ links: [httpLink({ url: `${origin}/test/trpc` })] }),
      });
      // Closing stdin tells the server to exit.
      child.stdin!.end();
      await new Promise((done) => child.once("exit", done));
    },
    { scope: "worker" },
  ],
  baseURL: async ({ biff }, use) => {
    await use(biff.origin);
  },
  freshServer: [
    async ({ biff }, use) => {
      await biff.fakes.reset.mutate();
      await use();
    },
    { auto: true },
  ],
});

export { expect };

/**
 * Wait for the server's `BIFF_TEST_PORT=<port>` line, and return its origin.
 *
 * Everything the server prints goes on to this worker's output, so the pipe never fills up and
 * blocks the server. I.e. a server warning shows up beside the test that caused it.
 */
function listeningOrigin(stdout: NodeJS.ReadableStream): Promise<string> {
  return new Promise((done, fail) => {
    // What the server printed before it listened; undefined once the port is known.
    let output: string | undefined = "";
    stdout.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      if (output === undefined) return;
      output += chunk.toString();
      const port = /^BIFF_TEST_PORT=(\d+)$/m.exec(output)?.[1];
      if (!port) return;
      output = undefined;
      done(`http://127.0.0.1:${port}`);
    });
    stdout.on("end", () => fail(new Error("The browser-test server exited before it listened")));
  });
}
