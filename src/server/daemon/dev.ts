// The API runs in Bun; Vite remains a plain client dev server with an /api proxy.
import { daemonOrigin } from "./daemonConfig";
const api = (await apiRunning())
  ? undefined
  : Bun.spawn(["bun", "--watch", "src/server/daemon/index.ts"], {
      stdout: "inherit",
      stderr: "inherit",
    });
const vite = Bun.spawn(
  ["bun", "node_modules/vite/bin/vite.js", "--host", "127.0.0.1", ...process.argv.slice(2)],
  { stdout: "inherit", stderr: "inherit" },
);
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
await Promise.race(api ? [api.exited, vite.exited] : [vite.exited]);
stop();

/** Stop the API daemon this launcher started, if any, and Vite, so neither outlives it. */
function stop() {
  api?.kill();
  vite.kill();
}

/** The CLI may already have started the shared API daemon. */
async function apiRunning(): Promise<boolean> {
  try {
    const response = await fetch(`${daemonOrigin}/api/health`, {
      signal: AbortSignal.timeout(500),
    });
    const result = (await response.json()) as { name?: string };
    return response.ok && result.name === "biff";
  } catch {
    return false;
  }
}
