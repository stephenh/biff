import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { FakeGitHub } from "../../fakes/FakeGitHub";
import { createApi } from "../../../src/server/daemon/api";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { Storage } from "../../../src/server/database/storage";
import { testServices } from "../../support/testServices";

const publicOrigin = "https://biff.draconian.app";

describe("api", () => {
  let services: Services;

  let github: FakeGitHub;

  beforeEach(() => {
    github = new FakeGitHub();
    services = testServices(new Storage(":memory:"), github, "me");
  });
  afterEach(async () => {
    await stopServices(services);
  });

  test.each(["127.0.0.1", "localhost", "[::1]"])(
    "accepts default loopback host %s",
    async (host) => {
      // Given no public origin is configured
      const api = createApi(services);

      // When a local client checks the daemon
      const response = await api(new Request(`http://${host}:4567/api/health`));

      // Then the CLI health protocol is available
      expect(await response.json()).toEqual({ name: "biff", version: 2, publicOrigin: null });
    },
  );

  test("accepts local CLI writes without browser headers", async () => {
    // Given no public origin is configured
    const api = createApi(services);

    // When a local non-browser client writes a preference
    await api(preferencesRequest("http://127.0.0.1:4567"));

    // Then the preference is saved
    expect(services.inbox.preferences("authored")).toEqual({ repository: "example/project" });
  });

  test.each(["https://biff.draconian.app", "http://rebind.example", "http://100.70.106.46:4567"])(
    "rejects unconfigured host %s",
    async (origin) => {
      // Given the default localhost-only policy
      const api = createApi(services);

      // When an untrusted Host reaches the loopback listener
      const response = await api(new Request(`${origin}/api/health`));

      // Then DNS rebinding and remote names remain forbidden
      expect(response.status).toBe(403);
    },
  );

  test("accepts same-origin localhost browser writes", async () => {
    // Given the default localhost-only policy
    const api = createApi(services);

    // When the local browser writes with its own origin
    await api(
      preferencesRequest("http://localhost:4567", {
        Origin: "http://localhost:4567",
        "Sec-Fetch-Site": "same-origin",
      }),
    );

    // Then the preference is saved
    expect(services.inbox.preferences("authored").repository).toBe("example/project");
  });

  test("rejects cross-origin localhost writes", async () => {
    // Given the default localhost-only policy
    const api = createApi(services);

    // When a different local port tries to write
    const response = await api(
      preferencesRequest("http://localhost:4567", { Origin: "http://localhost:9999" }),
    );

    // Then localhost is not a blanket origin allowlist
    expect(response.status).toBe(403);
  });

  test("accepts the configured HTTPS origin", async () => {
    // Given an explicit public origin
    const api = createApi(services, publicOrigin);

    // When a request uses that exact origin
    const response = await api(
      new Request(`${publicOrigin}/api/health`, { headers: { Origin: publicOrigin } }),
    );

    // Then the public API is available
    expect(response.status).toBe(200);
  });

  test("accepts HTTPS browser writes across Caddy's HTTP upstream hop", async () => {
    // Given the configured API behind an HTTP loopback listener
    const api = createApi(services, publicOrigin);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: api });

    try {
      // When Caddy preserves the public Host and the browser's HTTPS Origin, without forwarded headers
      const request = preferencesRequest(server.url.origin, {
        Host: "biff.draconian.app",
        Origin: publicOrigin,
        "Sec-Fetch-Site": "same-origin",
      });
      const response = await fetch(request);
      if (!response.ok) throw new Error(await response.text());

      // Then the real HTTP request saves the preference
      expect(services.inbox.preferences("authored").repository).toBe("example/project");
    } finally {
      await server.stop(true);
    }
  });

  test("keeps local browser access when a public origin is configured", async () => {
    // Given public access has been opted into
    const api = createApi(services, publicOrigin);

    // When a browser uses the existing localhost URL
    await api(preferencesRequest("http://127.0.0.1:4567", { Origin: "http://127.0.0.1:4567" }));

    // Then local writes still work
    expect(services.inbox.preferences("authored").repository).toBe("example/project");
  });

  test.each([
    "http://evil.example",
    "http://biff.draconian.app.evil.example",
    "http://sub.biff.draconian.app",
    "http://biff.draconian.app:4567",
  ])("rejects hostile or wrong-port public host %s", async (origin) => {
    // Given only one exact public authority is configured
    const api = createApi(services, publicOrigin);

    // When a different authority sends even the allowed Origin
    const response = await api(preferencesRequest(origin, { Origin: publicOrigin }));

    // Then the Origin cannot authorize a hostile Host
    expect(response.status).toBe(403);
  });

  test.each([
    "https://evil.example",
    "https://sibling.draconian.app",
    "http://biff.draconian.app",
    "https://biff.draconian.app:8443",
    "null",
    "not an origin",
    "https://biff.draconian.app/path",
  ])("rejects hostile or invalid browser origin %s", async (origin) => {
    // Given the configured public Host
    const api = createApi(services, publicOrigin);

    // When a write carries anything but the exact HTTPS browser origin
    const response = await api(preferencesRequest("http://biff.draconian.app", { Origin: origin }));

    // Then the write is forbidden, including same-site sibling domains
    expect(response.status).toBe(403);
  });

  test("does not treat the public origin as same-origin with localhost", async () => {
    // Given both local and public access are allowed
    const api = createApi(services, publicOrigin);

    // When the public browser tries to write through the localhost authority
    const response = await api(
      preferencesRequest("http://127.0.0.1:4567", { Origin: publicOrigin }),
    );

    // Then allowed origins are not interchangeable
    expect(response.status).toBe(403);
  });

  test("does not treat localhost as same-origin with the public host", async () => {
    // Given both local and public access are allowed
    const api = createApi(services, publicOrigin);

    // When a localhost browser targets the public authority
    const response = await api(
      preferencesRequest("http://biff.draconian.app", { Origin: "http://127.0.0.1:4567" }),
    );

    // Then the browser origin must match the requested authority
    expect(response.status).toBe(403);
  });

  test("rejects cross-site writes even with an otherwise valid public origin", async () => {
    // Given the configured public API
    const api = createApi(services, publicOrigin);

    // When a cross-site request attempts a preference write
    await api(
      preferencesRequest("http://biff.draconian.app", {
        Origin: publicOrigin,
        "Sec-Fetch-Site": "cross-site",
      }),
    );

    // Then the preference remains unchanged
    expect(services.inbox.preferences("authored").repository).toBe("");
  });

  test("rejects cross-site reads without Origin", async () => {
    // Given the default localhost-only policy
    const api = createApi(services);

    // When a foreign site attempts to read local data
    const response = await api(
      new Request("http://127.0.0.1:4567/api/health", {
        headers: { "Sec-Fetch-Site": "cross-site" },
      }),
    );

    // Then missing Origin does not bypass Fetch Metadata protection
    expect(response.status).toBe(403);
  });

  test("does not trust forwarded headers to authorize a hostile Host", async () => {
    // Given an explicitly configured public origin
    const api = createApi(services, publicOrigin);

    // When an attacker claims that origin through proxy headers
    const response = await api(
      new Request("http://evil.example/api/health", {
        headers: {
          Forwarded: "host=biff.draconian.app;proto=https",
          "X-Forwarded-Host": "biff.draconian.app",
          "X-Forwarded-Proto": "https",
        },
      }),
    );

    // Then only the actual request authority grants access
    expect(response.status).toBe(403);
  });

  test("ignores forwarded headers on a valid public request", async () => {
    // Given the configured public API
    const api = createApi(services, publicOrigin);

    // When proxy headers claim a different host or scheme
    const response = await api(
      new Request("http://biff.draconian.app/api/health", {
        headers: {
          Origin: publicOrigin,
          "X-Forwarded-Host": "evil.example",
          "X-Forwarded-Proto": "http",
        },
      }),
    );

    // Then proxy headers cannot change the configured origin comparison
    expect(response.status).toBe(200);
  });

  test.each([
    "",
    "not a URL",
    "http://biff.draconian.app",
    "https://*.draconian.app",
    "https://user:password@biff.draconian.app",
    "https://biff.draconian.app/path",
    "https://biff.draconian.app?query",
    "https://biff.draconian.app#fragment",
  ])("fails closed for invalid public configuration %s", (origin) => {
    // Given an invalid explicit public-origin setting
    // When the API is initialized
    // Then startup fails rather than weakening the default policy
    expect(() => createApi(services, origin)).toThrow("BIFF_PUBLIC_ORIGIN must be an HTTPS origin");
  });

  test.each([undefined, "https://biff.example:8443/"])(
    "the CLI uses browser origin %s for dashboard links and keeps API calls local",
    async (browserOrigin) => {
      // Given a running local daemon that also permits the public origin
      const api = createApi(services, publicOrigin);
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: api });

      try {
        // When the CLI is run with the public-origin setting too
        const cli = new URL("../../../src/cli/biff.ts", import.meta.url).pathname;
        const child = Bun.spawn([process.execPath, cli, "--dashboard", "--no-open"], {
          env: {
            ...process.env,
            BIFF_PORT: String(server.port),
            BIFF_PUBLIC_ORIGIN: publicOrigin,
            BIFF_BROWSER_ORIGIN: browserOrigin,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const output = await new Response(child.stdout).text();
        if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());

        // Then only the browser setting overrides the local link
        expect(output.trim()).toBe(new URL("/workspaces", browserOrigin ?? server.url).href);
      } finally {
        await server.stop(true);
      }
    },
  );

  test("the local API rejects cross-origin mutation requests", async () => {
    // Given a PR on GitHub
    github.open("example/project/12");
    // And a request to comment on it from an unrelated website
    const request = new Request("http://127.0.0.1:4567/api/trpc/pr.postComment", {
      method: "POST",
      headers: { Origin: "https://example.com", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: { repo: "example/project", number: 12 }, body: "Not sent" }),
    });
    // When the daemon handles it
    await createApi(services)(request);
    // Then GitHub holds no comment
    expect(github.pr("example/project/12").published.comments).toEqual([]);
  });

  test("an agent can print a mobile PR link from a GitHub file URL without a daemon", async () => {
    // Given a browser origin and a link copied from the Files changed tab
    const cli = new URL("../../../src/cli/biff.ts", import.meta.url).pathname;
    const url = "https://github.com/Example/Project/pull/12/files#diff-123";
    // When the agent requests a link without a local checkout
    const child = Bun.spawn([process.execPath, cli, "--mobile-pr", url], {
      cwd: tmpdir(),
      env: { ...process.env, BIFF_BROWSER_ORIGIN: publicOrigin, BIFF_PORT: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
    // Then the link opens the full PR on the configured host
    expect((await new Response(child.stdout).text()).trim()).toBe(
      `${publicOrigin}/mobile/pr/example/project/12`,
    );
  });
  test("the CLI rejects a GitHub URL that would change the mobile route", async () => {
    // Given a URL with a parent directory instead of a repository
    const cli = new URL("../../../src/cli/biff.ts", import.meta.url).pathname;
    // When the agent requests a mobile link
    const child = Bun.spawn(
      [process.execPath, cli, "--mobile-pr", "https://github.com/example/../pull/12"],
      { stderr: "pipe" },
    );
    // Then the command fails instead of linking to another review
    expect(await child.exited).toBe(1);
  });

  test.each([
    { source: "the daemon", origin: publicOrigin, browser: undefined, expected: publicOrigin },
    {
      source: "the browser override",
      origin: publicOrigin,
      browser: "https://other.example:8443/",
      expected: "https://other.example:8443",
    },
    { source: "loopback", origin: undefined, browser: undefined, expected: undefined },
  ])("agent review links use $source while the CLI starts the session locally", async (config) => {
    // Given a CLI that does not inherit the daemon's environment
    const id = crypto.randomUUID();
    const session = { id, snapshot: { workingCopy: { id: "wc" } } };
    const api = createApi(services, config.origin);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/api/trpc/agentSessions.start")
          return Response.json({ result: { data: session } });
        return api(request);
      },
    });

    try {
      // When the agent starts a review without opening the browser
      const output = await agentCli(["review", "start", "--no-open"], {
        BIFF_PORT: String(server.port),
        BIFF_BROWSER_ORIGIN: config.browser,
      });
      // Then both links take the reader to the same session
      const origin = config.expected ?? server.url.origin;
      expect(JSON.parse(output)).toMatchObject({
        url: `${origin}/workspaces/wc?review=${id}`,
        mobileUrl: `${origin}/mobile/${id}`,
      });
    } finally {
      await server.stop(true);
    }
  });

  test("an agent with only BIFF_PUBLIC_ORIGIN can share a PR without a daemon", async () => {
    // Given a public origin in the agent's own environment
    const env = { BIFF_PUBLIC_ORIGIN: publicOrigin, BIFF_PORT: "0" };
    // When the agent requests a mobile link
    const link = await agentCli(["--mobile-pr", "https://github.com/a/b/pull/1"], env);
    // Then the link uses the public origin
    expect(link).toBe(`${publicOrigin}/mobile/pr/a/b/1`);
  });

  if (process.platform === "linux") {
    test.each(["same", "different"])(
      "uses the service's origin only when its port matches the older daemon's port (%s port)",
      async (port) => {
        // Given a daemon that predates publicOrigin in the health response
        const directory = await mkdtemp("/tmp/opencode/biff-service-");
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: () => Response.json({ name: "biff", version: 2 }),
        });
        try {
          // And an active user service with its own environment
          const servicePort = port === "same" ? server.port : 1234;
          await writeFile(
            `${directory}/systemctl`,
            `#!/bin/sh\necho active\necho BIFF_PORT=${servicePort} BIFF_PUBLIC_ORIGIN=${publicOrigin}\n`,
            { mode: 0o755 },
          );
          // When the agent requests a mobile link
          const link = await agentCli(["--mobile-pr", "https://github.com/a/b/pull/1"], {
            BIFF_PORT: String(server.port),
            PATH: directory,
          });
          // Then the CLI uses the service's origin only for its own daemon
          const origin = port === "same" ? publicOrigin : server.url.origin;
          expect(link).toBe(`${origin}/mobile/pr/a/b/1`);
        } finally {
          await server.stop(true);
          await rm(directory, { recursive: true });
        }
      },
    );
  }
});

/** Keep the developer's link settings out of the agent's environment. */
async function agentCli(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const cli = new URL("../../../src/cli/biff.ts", import.meta.url).pathname;
  const child = Bun.spawn([process.execPath, cli, ...args], {
    env: { ...process.env, BIFF_BROWSER_ORIGIN: undefined, BIFF_PUBLIC_ORIGIN: undefined, ...env },
    stderr: "pipe",
  });
  const output = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
  return output.trim();
}

/** Exercise a real JSON write without running jj or contacting GitHub. */
function preferencesRequest(origin: string, headers: Record<string, string> = {}): Request {
  return new Request(`${origin}/api/trpc/inbox.savePreferences`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ tab: "authored", repository: "example/project" }),
  });
}
