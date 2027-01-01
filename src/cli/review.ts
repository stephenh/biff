import { createHash } from "node:crypto";
import type { AgentSession } from "../shared/agentSessions/agentSessions";
import { runCommand } from "../server/daemon/commands";
import { type DaemonHealth, daemonOrigin } from "../server/daemon/daemonConfig";
import { agentBrowserOrigin, biffClient } from "./client";
import { openCodePrefix } from "../shared/agentSessions/agentSessions";
import { githubPullRequest, reviewAlias } from "../shared/reviews/reviewAliases";

/**
 * Run one `biff review` command and print the agent session it returns as JSON.
 *
 * `start` and `get` include the mobile and full diff links. `start` opens the full diff
 * unless `--no-open` is given. `start --pr` prints only the session's ID and the PR's links. Agents
 * run it after opening a PR, and the session's whole patch would fill their context.
 *
 * Every other command names the session's ID. `reply` derives its submission ID from the session,
 * thread and text, so running the same reply twice adds it once. I.e.
 * `biff review reply <id> <thread> --body "Fixed"` prints the session with the new reply.
 */
export async function reviewCommand(args: string[], health: DaemonHealth): Promise<void> {
  const biff = biffClient(daemonOrigin).agentSessions;
  const action = args[0];
  const id = args[1];
  if (action !== "start" && (!id || !/^[a-f0-9-]{36}$/.test(id)))
    throw new Error("Expected a review ID; run biff review start first");

  if (action === "start" || action === "get") {
    const origin = await agentBrowserOrigin(health);
    const prUrl = action === "start" ? option(args, "--pr") : undefined;
    const pr = prUrl === undefined ? undefined : githubPullRequest(prUrl);
    if (prUrl !== undefined && !pr)
      throw new Error("Usage: biff review start --pr https://github.com/OWNER/REPO/pull/NUMBER");
    const session =
      action === "start"
        ? await biff.start.mutate({
            path: process.cwd(),
            revision: option(args, "--rev"),
            bookmark: option(args, "--bookmark"),
            pr,
            agentSession: option(args, "--session") ?? openCodeSession(),
          })
        : await biff.get.query({ id });
    const url = pr
      ? `${origin}/pr/${reviewAlias(pr)}`
      : `${origin}/workspaces/${session.snapshot.workingCopy.id}?review=${session.id}`;
    const mobileUrl = pr
      ? `${origin}/mobile/pr/${reviewAlias(pr)}`
      : `${origin}/mobile/${session.id}`;
    console.log(JSON.stringify({ ...(pr ? { id: session.id } : session), url, mobileUrl }));
    if (action === "start" && !args.includes("--no-open"))
      await runCommand([process.platform === "darwin" ? "open" : "xdg-open", url]);
    return;
  }

  let session: AgentSession;
  if (action === "wait") {
    // Long polls answer within about 25 seconds and can safely be repeated after disconnects.
    const after = option(args, "--after");
    session = await biff.wait.query({ id, after: after === undefined ? undefined : Number(after) });
  } else if (action === "reply") {
    const body = option(args, "--body");
    if (!body || !args[2]) throw new Error("Usage: biff review reply ID THREAD --body TEXT");
    session = await biff.reply.mutate({
      id,
      threadId: args[2],
      body,
      submissionId: replySubmissionId(id, args[2], body),
    });
  } else if (action === "resolve" || action === "reopen") {
    if (!args[2]) throw new Error(`Usage: biff review ${action} ID THREAD`);
    session = await biff.resolve.mutate({
      id,
      threadId: args[2],
      resolved: action === "resolve",
    });
  } else if (action === "ack") {
    const value = Number(args[2]);
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error("Usage: biff review ack ID VERSION");
    session = await biff.acknowledge.mutate({ id, version: value });
  } else if (action === "refresh") session = await biff.refresh.mutate({ id });
  else if (action === "finish") session = await biff.finish.mutate({ id });
  else
    throw new Error(
      "Unknown review command. Use start, get, wait, reply, resolve, reopen, ack, refresh, or finish.",
    );
  console.log(JSON.stringify(session));
}

/**
 * A submission ID that stays the same whenever an agent reruns this exact reply.
 *
 * An agent that reruns `biff review reply` after a lost response sends the same ID, so the server
 * adds the message once. The cost is that posting identical text to one thread twice on purpose
 * also adds it once.
 *
 * The ID hashes the session, thread and text, then shapes the first 32 hex digits as a UUID, which
 * `SubmissionId` requires. The version digit becomes 8, which RFC 9562 reserves for custom IDs, and
 * the variant digit keeps its low two bits and sets the high bits to `10`, so it is 8, 9, a or b.
 * I.e. hash `0123456789abcdef0123…` becomes `01234567-89ab-8def-8123-…`.
 */
function replySubmissionId(session: string, thread: string, body: string): string {
  const hex = createHash("sha256")
    .update(JSON.stringify([session, thread, body]))
    .digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0b0011) | 0b1000).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The OpenCode conversation running this command, or undefined on other hosts. */
function openCodeSession(): string | undefined {
  // OpenCode sets this variable in its agents' shells. Add the prefix here, because the plugin
  // ignores sessions without it, and an agent could forget it.
  const id = process.env.OPENCODE_SESSION_ID;
  return id ? `${openCodePrefix}${id}` : undefined;
}

/** Parse value flags without accidentally treating the next flag as their value. */
function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  if (!args[index + 1] || args[index + 1].startsWith("--"))
    throw new Error(`Missing value for ${name}`);
  return args[index + 1];
}
