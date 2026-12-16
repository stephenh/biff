#!/usr/bin/env bun
import { mkdir, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runCommand } from "../server/daemon/commands";
import {
  apiVersion,
  daemonOrigin,
  daemonPort,
  dataDirectory,
  parseOrigin,
} from "../server/daemon/daemonConfig";
import { TRPCClientError } from "@trpc/client";
import { biffClient } from "./client";
import { reviewCommand } from "./review";
import { githubPullRequest, reviewAlias } from "../shared/reviewAlias";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log(
    "biff --mobile-pr GITHUB_PR_URL  (print a mobile link without opening a browser)\n" +
      "biff [@|@-|REV] [--no-open]\nbiff --dashboard\nbiff --prs\nbiff review start [--session ID] [--rev REV | --bookmark NAME] [--no-open]\nbiff review get|wait|refresh|finish ID\nbiff review wait ID [--after VERSION]\nbiff review reply ID THREAD --body TEXT\nbiff review resolve|reopen ID THREAD\nbiff review ack ID VERSION\n\nRegisters the current JJ or Git working copy and opens its diff. Agent reviews require a running Biff service and default to @. In Git, @ reviews working-tree edits and @- reviews HEAD; --bookmark selects a branch. BIFF_PORT defaults to 4567.",
  );
} else {
  try {
    const browserOrigin =
      parseOrigin("BIFF_BROWSER_ORIGIN", process.env.BIFF_BROWSER_ORIGIN)?.origin ?? daemonOrigin;
    // Link generation also works outside a checkout or on an agent host without a local daemon.
    if (args[0] === "--mobile-pr") {
      const pr = githubPullRequest(args[1] ?? "");
      if (!pr) {
        console.error("Usage: biff --mobile-pr https://github.com/OWNER/REPO/pull/NUMBER");
        process.exit(1);
      }
      console.log(`${browserOrigin}/mobile/pr/${reviewAlias(pr)}`);
      process.exit(0);
    }
    if (args[0] === "review") {
      await ensureDaemon("connect-only");
      await reviewCommand(args.slice(1), browserOrigin);
    } else {
      await ensureDaemon("auto-start");
      let path = args.includes("--prs") ? "/prs" : "/workspaces";
      if (!args.includes("--dashboard") && !args.includes("--prs")) {
        const result = await biffClient(daemonOrigin).workingCopies.add.mutate({
          path: process.cwd(),
        });
        const revision = args.find((arg) => !arg.startsWith("--"));
        path = `/workspaces/${result.id}${revision ? `?rev=${encodeURIComponent(revision)}` : ""}`;
      }
      const url = browserOrigin + path;
      console.log(url);
      if (!args.includes("--no-open"))
        await runCommand([process.platform === "darwin" ? "open" : "xdg-open", url]);
    }
  } catch (error) {
    // The daemon's message (such as "Thread not found") is what the reader or agent needs, not tRPC's whole error object.
    if (!(error instanceof TRPCClientError)) throw error;
    console.error(`biff: ${error.message}`);
    process.exit(1);
  }
}

/**
 * Wait for a compatible daemon before sending the command.
 *
 * A review agent can poll during a deploy. If its daemon took the service's port,
 * the browser would connect to the agent's daemon instead of the service.
 */
async function ensureDaemon(mode: "connect-only" | "auto-start"): Promise<void> {
  // Share the five-second startup window across probes, even when each one times out.
  const deadline = AbortSignal.timeout(5_000);
  for (let attempt = 0; !deadline.aborted; attempt++) {
    const running = await runningVersion(deadline);
    if (running !== undefined) {
      if (running >= apiVersion) return;
      console.error(
        `biff: The daemon on port ${daemonPort} is older than this CLI. Ask the operator to update Biff.`,
      );
      process.exit(1);
    }
    if (attempt === 0 && mode === "auto-start") await startDaemon();
    await Bun.sleep(100);
  }
  if (mode === "connect-only") {
    console.error(
      `biff: No Biff service responded on port ${daemonPort}. Do not start a daemon. Retry when the service is available.`,
    );
    process.exit(1);
  }
  throw new Error(`Biff did not start. Check ${dataDirectory}/daemon.log`);
}

/** Start a local daemon for an interactive viewer command. */
async function startDaemon(): Promise<void> {
  await mkdir(dataDirectory, { recursive: true });
  const log = await open(join(dataDirectory, "daemon.log"), "a", 0o600);
  const child = Bun.spawn(
    [process.execPath, resolve(import.meta.dir, "../server/daemon/index.ts")],
    {
      stdin: "ignore",
      stdout: log.fd,
      stderr: log.fd,
    },
  );
  child.unref();
  await log.close();
}

/** The API version of the Biff on the port, or undefined when nothing (or something other than Biff) answers. */
async function runningVersion(deadline: AbortSignal): Promise<number | undefined> {
  try {
    const response = await fetch(`${daemonOrigin}/api/health`, {
      signal: AbortSignal.any([deadline, AbortSignal.timeout(500)]),
    });
    const body = (await response.json()) as { name?: string; version: number };
    return response.ok && body.name === "biff" ? body.version : undefined;
  } catch {
    return undefined;
  }
}
