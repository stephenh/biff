import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createApi } from "./api";
import { GitHub } from "./github";
import { runCommand } from "./commands";
import { Workspaces } from "./workspaces";
import { AgentSessions } from "./agentSessions";
import { Inbox } from "./inbox";
import { Storage } from "./storage";
import { GitHubViewedSync } from "./githubViewedSync";
import { LocalPrLinks } from "./localPrLinks";
import { PullRequestReads } from "./pullRequestReads";

const data =
  process.env.BIFF_DATA_DIR ||
  join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "biff");
const dist = resolve(import.meta.dir, "../dist");
const storage = new Storage(join(data, "inbox.sqlite"));
const github = new GitHub(runCommand, storage);
const viewer = await github.viewerLogin();
const inbox = new Inbox(storage, viewer, github);
inbox.start();
const workspaces = new Workspaces(storage);
const localPrLinks = new LocalPrLinks(storage, workspaces);
localPrLinks.start();
const githubViewedSync = new GitHubViewedSync(storage, github);
githubViewedSync.start();
const prReads = new PullRequestReads(storage, github);
const api = createApi(
  {
    workspaces,
    github,
    inbox,
    agentSessions: new AgentSessions(storage),
    storage,
    githubViewedSync,
    localPrLinks,
    prReads,
  },
  process.env.BIFF_PUBLIC_ORIGIN,
);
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
