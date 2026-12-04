import type { Storage } from "./storage";
import { acceptSnapshot } from "./reviewSnapshots";
import { prepareLocalReview } from "./localReview";
import { localReview, recordPullRequest } from "./reviewStore";
import { GitHub } from "./github";
import { Workspaces } from "./workspaces";
import type { Reviews } from "./reviews";
import { reviewApi } from "./reviewApi";
import type { Inbox } from "./inbox";
import type { GitHubViewedSync } from "./githubViewedSync";
import type { LocalPrLinks } from "./localPrLinks";
import { startReviewReconciliation } from "./reviewReconciliation";
import { parsePatchFiles } from "@pierre/diffs";
import { PullRequestReads } from "./pullRequestReads";
import { SymbolIndexes } from "./symbolIndexes";
import { handleTrpc } from "./trpc/router";

export interface Services { workspaces: Workspaces; github: GitHub; reviews?: Reviews; storage?: Storage; inbox?: Inbox; githubViewedSync?: GitHubViewedSync; localPrLinks?: LocalPrLinks; prReads?: PullRequestReads; symbols?: SymbolIndexes }

/**
 * Route local and explicitly configured public API requests; browser paths use the SPA.
 *
 * The public origin is deployment configuration, never a value inferred from request headers.
 */
export function createApi(services: Services, publicOrigin?: string) {
  const publicUrl = configuredPublicOrigin(publicOrigin);
  const prReads = services.prReads ?? (services.storage ? new PullRequestReads(services.storage, services.github) : undefined);
  const symbols = services.symbols ?? (services.storage ? new SymbolIndexes(services.storage) : undefined);
  if (services.reviews && services.storage) services.reviews.connectDiscussions();
  return async function handle(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      // Reject cross-site requests and DNS rebinding to the local command runner.
      const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
      // Caddy preserves Host but terminates HTTPS. Never derive trust from forwarded headers.
      const publicHost = publicUrl && url.host === publicUrl.host && ["http:", "https:"].includes(url.protocol);
      if (!local && !publicHost) return failure(publicUrl ? "Host is not allowed" : "Local requests only", 403);

      const origin = request.headers.get("origin");
      const expectedOrigin = local ? url.origin : publicUrl?.origin;
      if (origin !== null && origin !== expectedOrigin) return failure("Cross-origin requests are not allowed", 403);
      if (request.headers.get("sec-fetch-site") === "cross-site") return failure("Cross-site requests are not allowed", 403);

      // Typed procedures share the host and origin checks above.
      if (url.pathname.startsWith("/api/trpc/")) return await handleTrpc(request, { ...services, prReads, symbols });
      const path = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      const method = request.method;
      if (path[1] === "reviews" && services.reviews) return await reviewApi(request, services.reviews, services.workspaces, services.storage, services.github);
      if (url.pathname === "/api/health" && method === "GET") return json({ name: "biff", version: 1 });
      if (path[1] === "github" && path[2] === "attachment" && path.length === 4 && method === "GET") return await services.github.attachment(path[3]);
      // The `biff` CLI registers its working copy here; the browser uses `workspaces.add`.
      if (url.pathname === "/api/workspaces" && method === "POST") {
        const body = await readBody(request);
        return json(await services.workspaces.add(text(body.path, "path"), body.name === undefined ? undefined : text(body.name, "name")));
      }
      if (path[1] === "workspaces" && path[3] === "review" && path.length === 4 && method === "GET") {
        const revision = url.searchParams.get("rev");
        const snapshot = revision ? await services.workspaces.review(path[2], revision) : await services.workspaces.bookmarkReview(path[2], url.searchParams.get("bookmark") ?? undefined, "all", undefined, url.searchParams.get("follow") === "1" ? true : undefined);
        const prepared = services.storage ? await prepareLocalReview(services.storage, snapshot, services.github, services.workspaces) : snapshot;
        const changes = url.searchParams.get("changes") || "all";
        // Resolve the relationship before selecting a commit: the PR range can include
        // commits below the locally inferred parent bookmark.
        if (!revision && changes !== "all") {
          const selected = await services.workspaces.bookmarkReview(path[2], prepared.bookmark, changes, prepared.base?.commit_id, prepared.followWorkingCopy);
          const snapshot = { ...selected, baseLabel: prepared.baseLabel, baseOverride: undefined };
          return json(services.storage ? acceptSnapshot(services.storage.db, snapshot) : snapshot);
        }
        return json(prepared);
      }
      if (path[1] === "workspaces" && path[3] === "review" && path.length === 4 && method === "POST" && services.storage) {
        const body = await readBody(request);
        const snapshot = await services.workspaces.bookmarkReview(path[2], typeof body.bookmark === "string" ? body.bookmark : undefined);
        return json(await localReview(services.storage, snapshot, true));
      }
      if (path[1] === "github" && path[2] === "pr" && path.length === 7) {
        const repo = `${path[3]}/${path[4]}`;
        const number = path[5];
        const action = path[6];
        if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[1-9]\d*$/.test(number)) throw new Error("Invalid GitHub repository or PR number.");
        const scope = `${repo.toLowerCase()}/${number}`;
        if (action === "review" && method === "GET") {
          const review = await services.github.review(repo, number, url.searchParams.get("commit") || "all");
          if (services.storage) await recordPullRequest(services.storage, `${repo.toLowerCase()}/${number}`, review.commits.map((commit) => commit.sha), review.pr.state === "closed", review.pr.head.sha);
          if (review.pr.state !== "closed") services.localPrLinks?.schedule(`${repo.toLowerCase()}/${number}`, review.pr.head.sha);
          if (review.commit === "all" && services.storage && services.githubViewedSync) {
            startReviewReconciliation(services.storage, scope, { head: review.pr.head.sha, base: review.pr.base.sha },
              parsePatchFiles(review.patch, undefined, true).flatMap((entry) => entry.files.map((file) => file.name)), async (reporter) => {
                await services.github.syncThreads(repo, number, review);
                await services.githubViewedSync!.prepare(repo, number, review, reporter);
              });
            return json({ ...review, reconciliation: true });
          }
          if (review.commit === "all") await services.github.syncThreads(repo, number, review);
          return json(review);
        }
      }
      return failure("API endpoint not found", 404);
    } catch (error) {
      return failure(error instanceof Error ? error.message : "Request failed", 400);
    }
  };
}

/** Parse bounded JSON bodies before running any command. */
async function readBody(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) throw new Error("Expected application/json");
  const raw = await request.text();
  if (raw.length > 1_000_000) throw new Error("Request body is too large");
  const body: unknown = JSON.parse(raw);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Expected a JSON object");
  return body as Record<string, unknown>;
}


function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 65000) throw new Error(`Invalid ${label}`);
  return value;
}
function json(value: unknown): Response { return Response.json(value, { headers: { "Cache-Control": "no-store" } }); }
function failure(error: string, status: number): Response { return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } }); }

/** Fail startup rather than silently broadening an invalid public-origin setting. */
function configuredPublicOrigin(value?: string): URL | undefined {
  if (value === undefined) return;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.hostname.includes("*")) {
    throw new Error("BIFF_PUBLIC_ORIGIN must be an HTTPS origin without credentials, a path, query, fragment, or wildcard");
  }
  return url;
}
