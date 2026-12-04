import type { Storage } from "./storage";
import { GitHub } from "./github";
import { Workspaces } from "./workspaces";
import { AgentSessions } from "./agentSessions";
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
  workspaces: Workspaces;
  github: GitHub;
  storage: Storage;
  agentSessions: AgentSessions;
  prReads: PullRequestReads;
  symbols: SymbolIndexes;
  inbox?: Inbox;
  githubViewedSync?: GitHubViewedSync;
  localPrLinks?: LocalPrLinks;
}

/** Services a caller supplies. The ones that only wrap storage and GitHub default to new instances. */
export type ServiceOptions = Omit<Services, "agentSessions" | "prReads" | "symbols"> &
  Partial<Pick<Services, "agentSessions" | "prReads" | "symbols">>;

/**
 * Route local and explicitly configured public API requests; browser paths use the SPA.
 *
 * The browser, the `biff` CLI, and the OpenCode plugin call typed tRPC procedures under `/api/trpc`.
 * Only two plain HTTP routes are left: `/api/health`, which the CLI probes before it knows a Biff
 * is listening, and `/api/github/attachment/*`, which `<img>` tags in rendered Markdown load.
 *
 * The public origin is deployment configuration, never a value inferred from request headers.
 */
export function createApi(options: ServiceOptions, publicOrigin?: string) {
  const publicUrl = configuredPublicOrigin(publicOrigin);
  const services = completeServices(options);
  services.agentSessions.connectDiscussions();
  return async function handle(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      // Reject cross-site requests and DNS rebinding to the local command runner.
      const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
      // Caddy preserves Host but terminates HTTPS. Never derive trust from forwarded headers.
      const publicHost =
        publicUrl && url.host === publicUrl.host && ["http:", "https:"].includes(url.protocol);
      if (!local && !publicHost)
        return failure(publicUrl ? "Host is not allowed" : "Local requests only", 403);

      const origin = request.headers.get("origin");
      const expectedOrigin = local ? url.origin : publicUrl?.origin;
      if (origin !== null && origin !== expectedOrigin)
        return failure("Cross-origin requests are not allowed", 403);
      if (request.headers.get("sec-fetch-site") === "cross-site")
        return failure("Cross-site requests are not allowed", 403);

      // Typed procedures share the host and origin checks above.
      if (url.pathname.startsWith("/api/trpc/")) return await handleTrpc(request, services);
      const path = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      const method = request.method;
      // Version 2 serves agent reviews and working-copy registration over tRPC; the CLI checks it.
      if (url.pathname === "/api/health" && method === "GET")
        return json({ name: "biff", version: 2 });
      if (path[1] === "github" && path[2] === "attachment" && path.length === 4 && method === "GET")
        return await services.github.attachment(path[3]);
      return failure("API endpoint not found", 404);
    } catch (error) {
      return failure(error instanceof Error ? error.message : "Request failed", 400);
    }
  };
}

function json(value: unknown): Response {
  return Response.json(value, { headers: { "Cache-Control": "no-store" } });
}
function failure(error: string, status: number): Response {
  return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

/** Fill in the storage-backed services a caller did not supply. */
export function completeServices(options: ServiceOptions): Services {
  return {
    ...options,
    agentSessions: options.agentSessions ?? new AgentSessions(options.storage),
    prReads: options.prReads ?? new PullRequestReads(options.storage, options.github),
    symbols: options.symbols ?? new SymbolIndexes(options.storage),
  };
}

/** Fail startup rather than silently broadening an invalid public-origin setting. */
function configuredPublicOrigin(value?: string): URL | undefined {
  if (value === undefined) return;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.hostname.includes("*")
  ) {
    throw new Error(
      "BIFF_PUBLIC_ORIGIN must be an HTTPS origin without credentials, a path, query, fragment, or wildcard",
    );
  }
  return url;
}
