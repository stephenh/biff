// The real Biff server for one Playwright worker: real services, routes and SQLite, with fake
// GitHub and working copies. Run it with `bun test/support/browserServer.ts`. It prints
// `BIFF_TEST_PORT=<port>` once it listens.
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { createApi, serveApp } from "../../src/server/daemon/api";
import { createServices, stopServices } from "../../src/server/daemon/services";
import { Storage } from "../../src/server/database/storage";
import { FakeGitHub } from "../fakes/FakeGitHub";
import { FakeWorkingCopyProvider } from "../fakes/FakeWorkingCopyProvider";
import { testRouter, type TestServer } from "./testRouter";

// Playwright's global setup builds the app here before any worker starts.
const dist = process.env.BIFF_TEST_DIST;
if (!dist)
  throw new Error("BIFF_TEST_DIST must name the built app; run the specs through Playwright");
const app = serveApp(dist);

const server: TestServer = { ...fresh(), reset };
let api = createApi(server.services);

const listener = Bun.serve({
  hostname: "127.0.0.1",
  // Each worker binds its own free port, so workers and other checkouts never share a server.
  port: 0,
  idleTimeout: 120,
  // Test procedures send whole files, such as a 20,000-line working copy, so they may be larger.
  maxRequestBodySize: 16_000_000,
  fetch(request) {
    const path = new URL(request.url).pathname;
    // The app's own requests keep the daemon's 1 MB limit, so a browser test fails if it sends
    // more than the real daemon accepts.
    if (path.startsWith("/api/") && Number(request.headers.get("content-length")) > 1_000_000)
      return new Response("Request body too large", { status: 413 });
    if (path.startsWith("/test/trpc/"))
      return fetchRequestHandler({
        endpoint: "/test/trpc",
        req: request,
        router: testRouter,
        createContext: () => ({ server }),
      });
    return path.startsWith("/api/") ? api(request) : app(request);
  },
});
console.log(`BIFF_TEST_PORT=${listener.port}`);

// The worker that started this server closes stdin when it exits, even if it crashes.
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));

/**
 * Replace the database, the fakes and the services, so each test starts from nothing.
 *
 * Stopping the old services first lets their admitted background work finish against the old
 * database, so it can't write into the next test's. Deleting rows instead would keep the old
 * per-database queues and listeners; a fresh `Storage` starts new ones. This takes about 35 ms.
 */
async function reset(): Promise<void> {
  // A held GitHub call would keep the old services from draining, so end every hold first.
  for (const end of server.faults.values()) end();
  await stopServices(server.services);
  Object.assign(server, fresh());
  api = createApi(server.services);
}

/** An empty in-memory database with fresh fakes, and every service built over them. */
function fresh(): Omit<TestServer, "reset"> {
  const github = new FakeGitHub();
  // GitHub's My PRs search is `author:@me`, but FakeGitHub's finds every PR, and unit tests rely on
  // that. Each tracked PR keeps the first tab that saves it, so without this filter the two tabs'
  // refreshes would race to claim a Needs Review PR.
  const search = github.searchPullRequests.bind(github);
  github.searchPullRequests = async (tab) =>
    (await search(tab)).filter(
      (read) => tab === "requested" || read.pr.author.login.toLowerCase() === github.login,
    );
  const workingCopies = new FakeWorkingCopyProvider();
  const services = createServices(new Storage(":memory:"), github, github.login, {
    workingCopyProvider: workingCopies,
    executeTurn: async () => ({ body: "Claude's answer" }),
  });
  return { services, github, workingCopies, faults: new Map() };
}
