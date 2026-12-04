import type { Storage } from "./storage";
import { GitHub } from "./github";
import { Workspaces } from "./workspaces";
import { Reviews } from "./reviews";
import { reviewApi } from "./reviewApi";
import type { Inbox } from "./inbox";
import type { GitHubViewedSync } from "./githubViewedSync";
import type { LocalPrLinks } from "./localPrLinks";
import { PullRequestReads } from "./pullRequestReads";
import { SymbolIndexes } from "./symbolIndexes";
import { handleTrpc } from "./trpc/router";

/**
 * What every procedure can use. `server/index.ts` supplies all of it.
 *
 * The optional services are background work that tests leave out: `inbox` needs the viewer's
 * GitHub login, and without `githubViewedSync` a PR review syncs its threads inline instead of in
 * background reconciliation.
 */
export interface Services {
  workspaces: Workspaces; github: GitHub; storage: Storage; reviews: Reviews; prReads: PullRequestReads; symbols: SymbolIndexes;
  inbox?: Inbox; githubViewedSync?: GitHubViewedSync; localPrLinks?: LocalPrLinks;
}

/** Services a caller supplies. The ones that only wrap storage and GitHub default to new instances. */
export type ServiceOptions = Omit<Services, "reviews" | "prReads" | "symbols"> & Partial<Pick<Services, "reviews" | "prReads" | "symbols">>;

/**
 * Route local and explicitly configured public API requests; browser paths use the SPA.
 *
 * The browser calls typed tRPC procedures under `/api/trpc`. The few plain HTTP routes left serve
 * clients that are not the SPA: the `biff` CLI (`/api/health`, `POST /api/workspaces`), agent
 * sessions (`/api/reviews/*`), and `<img>` tags in rendered Markdown (`/api/github/attachment/*`).
 *
 * The public origin is deployment configuration, never a value inferred from request headers.
 */
export function createApi(options: ServiceOptions, publicOrigin?: string) {
  const publicUrl = configuredPublicOrigin(publicOrigin);
  const services = completeServices(options);
  services.reviews.connectDiscussions();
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
      if (url.pathname.startsWith("/api/trpc/")) return await handleTrpc(request, services);
      const path = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      const method = request.method;
      if (path[1] === "reviews") return await reviewApi(request, services.reviews, services.workspaces, services.storage, services.github);
      if (url.pathname === "/api/health" && method === "GET") return json({ name: "biff", version: 1 });
      if (path[1] === "github" && path[2] === "attachment" && path.length === 4 && method === "GET") return await services.github.attachment(path[3]);
      // The `biff` CLI registers its working copy here; the browser uses `workspaces.add`.
      if (url.pathname === "/api/workspaces" && method === "POST") {
        const body = await readBody(request);
        return json(await services.workspaces.add(text(body.path, "path"), body.name === undefined ? undefined : text(body.name, "name")));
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

/** Reject empty or oversized text from the CLI before it reaches the working-copy registry. */
function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 65000) throw new Error(`Invalid ${label}`);
  return value;
}
function json(value: unknown): Response { return Response.json(value, { headers: { "Cache-Control": "no-store" } }); }
function failure(error: string, status: number): Response { return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } }); }

/** Fill in the storage-backed services a caller did not supply. */
export function completeServices(options: ServiceOptions): Services {
  return {
    ...options,
    reviews: options.reviews ?? new Reviews(options.storage),
    prReads: options.prReads ?? new PullRequestReads(options.storage, options.github),
    symbols: options.symbols ?? new SymbolIndexes(options.storage),
  };
}

/** Fail startup rather than silently broadening an invalid public-origin setting. */
function configuredPublicOrigin(value?: string): URL | undefined {
  if (value === undefined) return;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.hostname.includes("*")) {
    throw new Error("BIFF_PUBLIC_ORIGIN must be an HTTPS origin without credentials, a path, query, fragment, or wildcard");
  }
  return url;
}
