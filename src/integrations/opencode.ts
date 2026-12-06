import { Plugin } from "@opencode/plugin";
import { resolve } from "node:path";
import { runCommand } from "../server/daemon/commands";
import { workingCopyRoot } from "../server/workingCopies/localWorkingCopyProvider";
import type { AgentSession } from "../shared/agentSession";
import { biffClient, isUnreachable } from "../cli/client";
import { forwardFeedback } from "./feedback";

/** Route posted comments to the originating conversation, including while it is busy. */
export default Plugin.define({
  id: "biff",
  async setup(ctx) {
    const origin = `http://127.0.0.1:${process.env.BIFF_PORT || 4567}`;
    const stop = new AbortController();
    // Every call carries `stop.signal`, so unloading the plugin also ends outstanding long polls.
    const biff = biffClient(origin).agentSessions;
    const watching = new Set<string>();
    const cli = resolve(import.meta.dir, "../cli/biff.ts");
    let workingCopy: string | undefined;

    await ctx.command.transform((editor) => {
      editor.add({
        name: "biff",
        description: "Review @ with live feedback, or /biff <name> for a JJ bookmark or Git branch",
        async execute(input) {
          const session = await ctx.session.get({ sessionID: input.sessionID });
          const target = input.prompt.text.trim();
          const args = target && target !== "@" ? ["--bookmark", target] : [];
          const output = await runCommand(
            ["bun", cli, "review", "start", "--session", `opencode:${input.sessionID}`, ...args],
            { cwd: session.location.directory },
          );
          const started: AgentSession = JSON.parse(output);
          await ctx.session.prompt({
            ...input.prompt,
            sessionID: input.sessionID,
            delivery: input.delivery,
            text: `Biff review ${started.id} is open at ${origin}/workspaces/${started.snapshot.workingCopy.id}?review=${started.id}. Load the biff skill. Push delivery is active: do not run a wait loop or acknowledge feedback yourself. Posted feedback will arrive here automatically. Use biff review reply/refresh to respond in the UI.\n\n${input.prompt.text}`,
          });
          watch(started);
        },
      });
    });

    // The session JSON holds both its conversation and its delivery cursor, so the plugin needs no database.
    const timer = setInterval(() => void restore(), 10_000);
    void restore();
    return () => {
      clearInterval(timer);
      stop.abort();
    };

    /** Reconnect to active agent sessions after a daemon or plugin restart. */
    async function restore() {
      try {
        // Sessions can start in a nested directory; Biff stores the canonical working-copy root.
        workingCopy ??= await workingCopyRoot(ctx.location.directory);
        const sessions = await biff.list.query({ workingCopy }, { signal: stop.signal });
        for (const session of sessions) watch(session);
      } catch (error) {
        // Biff need not be running until the first /biff invocation.
        if (!stop.signal.aborted && !isUnreachable(error)) console.error("Biff reconnect:", error);
      }
    }

    /** Each session has one local subscriber; stable prompt IDs also deduplicate host reloads. */
    function watch(session: AgentSession) {
      if (
        watching.has(session.id) ||
        !session.agentSession.startsWith("opencode:") ||
        stop.signal.aborted
      )
        return;
      watching.add(session.id);
      void forwardFeedback({
        session,
        signal: stop.signal,
        read: () => biff.wait.query({ id: session.id }, { signal: stop.signal }),
        acknowledge: (sequence) =>
          biff.acknowledge.mutate({ id: session.id, sequence }, { signal: stop.signal }),
        deliver: (prompt) => ctx.session.prompt(prompt),
      })
        .catch((error: unknown) => {
          if (!stop.signal.aborted) console.error("Biff feedback delivery:", error);
        })
        .finally(() => watching.delete(session.id));
    }
  },
});
