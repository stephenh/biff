import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where the daemon listens and keeps its data, which the CLI, the OpenCode plugin and the dev
 * server must agree on.
 *
 * `BIFF_PORT` defaults to 4567. `BIFF_DATA_DIR` defaults to `$XDG_DATA_HOME/biff`, which is
 * `~/.local/share/biff` when `XDG_DATA_HOME` is unset.
 */
export const defaultDaemonPort = 4567;
export const daemonPort = Number(process.env.BIFF_PORT || defaultDaemonPort);

/** The daemon's local origin, such as `http://127.0.0.1:4567`. */
export const daemonOrigin = `http://127.0.0.1:${daemonPort}`;

/** The directory that holds `inbox.sqlite` and the CLI-started daemon's log. */
export const dataDirectory =
  process.env.BIFF_DATA_DIR ||
  join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "biff");

/**
 * The API version `/api/health` reports. The CLI and the plugin refuse an older daemon.
 *
 * Raise it when a change to the procedures would break a CLI talking to an older daemon.
 */
export const apiVersion = 2;

/** Older daemons omit publicOrigin. A daemon that reports null serves only loopback. */
export interface DaemonHealth {
  name: "biff";
  version: number;
  publicOrigin?: string | null;
}

/** Fail early for invalid origins. The CLI's link destination never grants access to the daemon. */
export function parseOrigin(setting: string, value?: string): URL | undefined {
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
      `${setting} must be an HTTPS origin without credentials, a path, query, fragment, or wildcard`,
    );
  }
  return url;
}
