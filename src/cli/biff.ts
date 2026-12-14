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
      "biff [@|@-|REV] [--no-open]\nbiff --dashboard\nbiff --prs\nbiff review start [--session ID] [--rev REV | --bookmark NAME] [--no-open]\nbiff review get|wait|refresh|finish ID\nbiff review wait ID [--after VERSION]\nbiff review reply ID THREAD --body TEXT\nbiff review resolve|reopen ID THREAD\nbiff review ack ID VERSION\n\nRegisters the current JJ or Git working copy and opens its diff. Agent reviews default to @. In Git, @ reviews working-tree edits and @- reviews HEAD; --bookmark selects a branch. BIFF_PORT defaults to 4567.",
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
    await ensureDaemon();
    if (args[0] === "review") {
      await reviewCommand(args.slice(1), browserOrigin);
    } else {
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

/** Start the daemon unless one is already running; refuse a daemon older than this CLI. */
async function ensureDaemon() {
  const running = await runningVersion();
  if (running !== undefined && running < apiVersion) {
    throw new Error(
      `The Biff daemon on port ${daemonPort} is older than this CLI. Deploy or restart it with this version of Biff.`,
    );
  }
  if (running !== undefined) return;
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
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await runningVersion()) !== undefined) return;
    await Bun.sleep(100);
  }
  throw new Error(`Biff did not start. Check ${dataDirectory}/daemon.log`);
}

/** The API version of the Biff on the port, or undefined when nothing (or something other than Biff) answers. */
async function runningVersion(): Promise<number | undefined> {
  try {
    const response = await fetch(`${daemonOrigin}/api/health`, {
      signal: AbortSignal.timeout(500),
    });
    const body = (await response.json()) as { name?: string; version: number };
    return response.ok && body.name === "biff" ? body.version : undefined;
  } catch {
    return undefined;
  }
}
