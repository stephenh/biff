import { join, resolve, sep } from "node:path";
import type { Services } from "./services";
import { apiVersion } from "./daemonConfig";
import { handleTrpc } from "../trpc/router";
import { errorMessage } from "../../shared/errors";

/**
 * Route local and explicitly configured public API requests; browser paths use the SPA.
 *
 * The browser, the `biff` CLI, and the OpenCode plugin call typed tRPC procedures under `/api/trpc`.
 * There are two plain HTTP routes: `/api/health`, which the CLI probes before it knows a Biff
 * is listening, and `/api/github/attachment/*`, which `<img>` tags in rendered Markdown load.
 *
 * The public origin is deployment configuration, never a value inferred from request headers.
 */
export function createApi(services: Services, publicOrigin?: string) {
  const publicUrl = configuredPublicOrigin(publicOrigin);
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
        return json({ name: "biff", version: apiVersion });
      if (path[1] === "github" && path[2] === "attachment" && path.length === 4 && method === "GET")
        return await services.github.attachment(path[3]);
      return failure("API endpoint not found", 404);
    } catch (cause) {
      return failure(errorMessage(cause), 400);
    }
  };
}

/**
 * Serve the built browser app from `dist`, answering every unknown path with `index.html`.
 *
 * Client routes such as `/pr/acme/app/12` have no file, so the SPA handles them. A path that
 * resolves outside `dist`, such as `/../secret`, is not found rather than read.
 */
export function serveApp(dist: string): (request: Request) => Promise<Response> {
  return async function serve(request) {
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response("Not found", { status: 404 });
    const path = resolve(dist, `.${decodeURIComponent(new URL(request.url).pathname)}`);
    if (!path.startsWith(dist + sep) && path !== dist)
      return new Response("Not found", { status: 404 });
    const file = Bun.file(path);
    if (path !== dist && (await file.exists())) return new Response(file);
    const index = Bun.file(join(dist, "index.html"));
    if (!(await index.exists()))
      return new Response("Build Biff first: bun run build", { status: 503 });
    return new Response(index, { headers: { "Cache-Control": "no-cache" } });
  };
}

function json(value: unknown): Response {
  return Response.json(value, { headers: { "Cache-Control": "no-store" } });
}
function failure(error: string, status: number): Response {
  return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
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
