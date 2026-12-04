import type { ReviewSession } from "../shared/reviewSession";
import { runCommand } from "../server/commands";
import { biffClient } from "./client";

/** Expose structured feedback without coupling the review store to an agent host. */
export async function reviewCommand(args: string[], origin: string) {
  const biff = biffClient(origin).agentReview;
  const action = args[0];
  const id = args[1];
  let review: ReviewSession;
  if (action === "start") {
    review = await biff.start.mutate({
      path: process.cwd(),
      revision: option(args, "--rev"),
      bookmark: option(args, "--bookmark"),
      agentSession: option(args, "--session"),
    });
    const url = `${origin}/workspaces/${review.snapshot.workspace.id}?review=${review.id}`;
    console.log(JSON.stringify({ ...review, url }));
    if (!args.includes("--no-open"))
      await runCommand([process.platform === "darwin" ? "open" : "xdg-open", url]);
    return;
  }

  if (!id || !/^[a-f0-9-]{36}$/.test(id))
    throw new Error("Expected a review ID; run biff review start first");
  if (action === "get") review = await biff.get.query({ id });
  else if (action === "wait") {
    // Long polls answer within about 25 seconds and can safely be repeated after disconnects.
    const after = option(args, "--after");
    review = await biff.wait.query({ id, after: after === undefined ? undefined : Number(after) });
  } else if (action === "reply") {
    const body = option(args, "--body");
    if (!body || !args[2]) throw new Error("Usage: biff review reply ID THREAD --body TEXT");
    review = await biff.reply.mutate({ id, threadId: args[2], body, author: "agent" });
  } else if (action === "resolve" || action === "reopen") {
    if (!args[2]) throw new Error(`Usage: biff review ${action} ID THREAD`);
    review = await biff.resolve.mutate({
      id,
      threadId: args[2],
      resolved: action === "resolve",
      author: "agent",
    });
  } else if (action === "ack") {
    const value = Number(args[2]);
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error("Usage: biff review ack ID SEQUENCE");
    review = await biff.acknowledge.mutate({ id, sequence: value });
  } else if (action === "refresh") review = await biff.refresh.mutate({ id });
  else if (action === "finish") review = await biff.finish.mutate({ id });
  else
    throw new Error(
      "Unknown review command. Use start, get, wait, reply, resolve, reopen, ack, refresh, or finish.",
    );
  console.log(JSON.stringify(review));
}

/** Parse value flags without accidentally treating the next flag as their value. */
function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  if (!args[index + 1] || args[index + 1].startsWith("--"))
    throw new Error(`Missing value for ${name}`);
  return args[index + 1];
}
