#!/usr/bin/env bun
import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { runCommand } from "../server/daemon/commands";
import { TRPCClientError } from "@trpc/client";
import { apiVersion, biffClient } from "./client";
import { reviewCommand } from "./review";

const args = process.argv.slice(2);
const port = Number(process.env.BIFF_PORT || 4567);
const origin = `http://127.0.0.1:${port}`;
if (args.includes("--help")) {
  console.log(
    "biff [@|@-|REV] [--no-open]\nbiff --dashboard\nbiff --prs\nbiff review start [--session ID] [--rev REV | --bookmark NAME] [--no-open]\nbiff review get|wait|refresh|finish ID\nbiff review wait ID [--after SEQUENCE]\nbiff review reply ID THREAD --body TEXT\nbiff review resolve|reopen ID THREAD\nbiff review ack ID SEQUENCE\n\nRegisters the current JJ or Git working copy and opens its diff. Agent reviews default to @. In Git, @ reviews working-tree edits and @- reviews HEAD; --bookmark selects a branch. BIFF_PORT defaults to 4567.",
  );
} else {
  try {
    await ensureDaemon();
    if (args[0] === "review") {
      await reviewCommand(args.slice(1), origin);
    } else {
      let path = args.includes("--prs") ? "/prs" : "/workspaces";
      if (!args.includes("--dashboard") && !args.includes("--prs")) {
        const result = await biffClient(origin).workingCopies.add.mutate({ path: process.cwd() });
        const revision = args.find((arg) => !arg.startsWith("--"));
        path = `/workspaces/${result.id}${revision ? `?rev=${encodeURIComponent(revision)}` : ""}`;
      }
      const url = origin + path;
      console.log(url);
      if (!args.includes("--no-open"))
        await runCommand([process.platform === "darwin" ? "open" : "xdg-open", url]);
    }
  } catch (error) {
    // The daemon's message (such as "Thread not found") is what the user or agent needs, not tRPC's whole error object.
    if (!(error instanceof TRPCClientError)) throw error;
    console.error(`biff: ${error.message}`);
    process.exit(1);
  }
}

/** Reuse one local daemon across terminals and browser tabs. */
async function ensureDaemon() {
  const running = await runningVersion();
  if (running !== undefined && running < apiVersion) {
    throw new Error(
      `The Biff daemon on port ${port} is older than this CLI. Deploy or restart it with this version of Biff.`,
    );
  }
  if (running !== undefined) return;
  const directory =
    process.env.BIFF_DATA_DIR ||
    join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "biff");
  await mkdir(directory, { recursive: true });
  const log = await open(join(directory, "daemon.log"), "a", 0o600);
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
  throw new Error(`Biff did not start. Check ${directory}/daemon.log`);
}

/** The API version of the Biff on the port, or undefined when nothing (or something other than Biff) answers. */
async function runningVersion(): Promise<number | undefined> {
  try {
    const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(500) });
    const body = (await response.json()) as { name?: string; version?: number };
    return response.ok && body.name === "biff" ? (body.version ?? 1) : undefined;
  } catch {
    return undefined;
  }
}
