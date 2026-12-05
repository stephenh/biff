import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createApi } from "./api";
import { runCommand } from "./commands";
import { GitHub } from "../github/github";
import { createServices, startServices, stopServices } from "./services";
import { Storage } from "../database/storage";

const data =
  process.env.BIFF_DATA_DIR ||
  join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "biff");
const dist = resolve(import.meta.dir, "../../../dist");
const storage = new Storage(join(data, "inbox.sqlite"));
const github = new GitHub(runCommand, storage);
const services = createServices(storage, github, await github.viewerLogin());
startServices(services);
const api = createApi(services, process.env.BIFF_PUBLIC_ORIGIN);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.BIFF_PORT || 4567),
  idleTimeout: 120,
  maxRequestBodySize: 1_000_000,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return api(request);
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response("Not found", { status: 404 });
    const path = resolve(dist, `.${decodeURIComponent(url.pathname)}`);
    if (!path.startsWith(dist + sep) && path !== dist)
      return new Response("Not found", { status: 404 });
    const file = Bun.file(path);
    if (path !== dist && (await file.exists())) return new Response(file);
    const index = Bun.file(join(dist, "index.html"));
    if (!(await index.exists()))
      return new Response("Build Biff first: bun run build", { status: 503 });
    return new Response(index, { headers: { "Cache-Control": "no-cache" } });
  },
});
console.log(`Biff: ${server.url}`);

// systemd stops the service with SIGTERM; a terminal stops it with Ctrl-C.
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());

/**
 * Stop taking requests, let admitted work finish, and close the database before exiting.
 *
 * Open live streams would keep `server.stop()` waiting forever, so shutdown does not wait for it.
 */
async function shutdown(): Promise<void> {
  void server.stop();
  await stopServices(services);
  process.exit(0);
}
