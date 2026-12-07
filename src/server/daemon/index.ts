import { join, resolve } from "node:path";
import { createApi, serveApp } from "./api";
import { runCommand } from "./commands";
import { GhClient } from "../github/githubClient";
import { createServices, startServices, stopServices } from "./services";
import { Storage } from "../database/storage";
import { daemonPort, dataDirectory } from "./daemonConfig";

const app = serveApp(resolve(import.meta.dir, "../../../dist"));
const storage = new Storage(join(dataDirectory, "inbox.sqlite"));
const github = new GhClient(runCommand);
const services = createServices(storage, github, await github.viewer());
startServices(services);
const api = createApi(services, process.env.BIFF_PUBLIC_ORIGIN);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: daemonPort,
  idleTimeout: 120,
  maxRequestBodySize: 1_000_000,
  fetch(request) {
    return new URL(request.url).pathname.startsWith("/api/") ? api(request) : app(request);
  },
});
console.log(`Biff: ${server.url}`);

// systemd stops the service with SIGTERM; a terminal stops it with Ctrl-C.
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());

/**
 * Stop taking requests, let admitted work and open responses finish, and close the database.
 *
 * `stopServices` closes live streams and answers long polls, so `server.stop()` can settle
 * within its ten-second drain.
 */
async function shutdown(): Promise<void> {
  await stopServices(services, server.stop());
  process.exit(0);
}
