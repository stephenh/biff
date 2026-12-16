import { createTRPCClient, httpLink, TRPCClientError } from "@trpc/client";
import {
  type DaemonHealth,
  daemonOrigin,
  daemonPort,
  defaultDaemonPort,
  parseOrigin,
} from "../server/daemon/daemonConfig";
import type { AppRouter } from "../server/trpc/router";

/**
 * A typed client for a Biff daemon's tRPC procedures, used by the CLI and the OpenCode plugin.
 *
 * I.e. `biffClient("http://127.0.0.1:4567").agentSessions.get.query({ id })`.
 */
export function biffClient(origin: string) {
  return createTRPCClient<AppRouter>({ links: [httpLink({ url: `${origin}/api/trpc` })] });
}

/** Whether a call failed because nothing is listening, such as before the first `biff` starts a daemon. */
export function isUnreachable(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    (error instanceof TRPCClientError && error.cause instanceof TypeError)
  );
}

/** Probe loopback once. Only commands that require a daemon retry during startup. */
export async function daemonHealth(deadline?: AbortSignal): Promise<DaemonHealth | undefined> {
  try {
    const timeout = AbortSignal.timeout(500);
    const response = await fetch(`${daemonOrigin}/api/health`, {
      signal: deadline ? AbortSignal.any([deadline, timeout]) : timeout,
    });
    const body = (await response.json()) as DaemonHealth;
    if (response.ok && body.name === "biff" && typeof body.version === "number") return body;
  } catch {
    return undefined;
  }
}

/** An explicit destination for both interactive and agent links. */
export function browserOrigin(): string | undefined {
  return parseOrigin("BIFF_BROWSER_ORIGIN", process.env.BIFF_BROWSER_ORIGIN)?.origin;
}

/** OpenCode can run without the daemon's environment, so ask the daemon where to send readers. */
export async function agentBrowserOrigin(health?: DaemonHealth): Promise<string> {
  const configured =
    browserOrigin() ?? parseOrigin("BIFF_PUBLIC_ORIGIN", process.env.BIFF_PUBLIC_ORIGIN)?.origin;
  if (configured) return configured;

  // Reviews already checked the daemon. A standalone --mobile-pr can work even if the probe fails.
  const daemon = health ?? (await daemonHealth());
  if (!daemon || daemon.publicOrigin === null) return daemonOrigin;
  return (
    parseOrigin("BIFF_PUBLIC_ORIGIN", daemon.publicOrigin ?? legacyServiceOrigin())?.origin ??
    daemonOrigin
  );
}

/** Older releases don't advertise the origin. Only use the active user service on this CLI's port. */
function legacyServiceOrigin(): string | undefined {
  if (process.platform !== "linux" || !Bun.which("systemctl")) return;
  const result = Bun.spawnSync(
    ["systemctl", "--user", "show", "biff.service", "-p", "ActiveState,Environment", "--value"],
    { timeout: 500, stderr: "ignore" },
  );
  if (!result.success) return;
  const settings = result.stdout.toString();
  if (!/^active$/m.test(settings)) return;
  const port = settings.match(/(?:^|\s)BIFF_PORT=(\S+)/)?.[1];
  if (Number(port ?? defaultDaemonPort) !== daemonPort) return;
  return settings.match(/(?:^|\s)BIFF_PUBLIC_ORIGIN=(\S+)/)?.[1];
}
