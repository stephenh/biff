import { Plugin } from "@opencode/plugin";
import { resolve } from "node:path";
import { runCommand } from "../server/daemon/commands";
import { daemonOrigin } from "../server/daemon/daemonConfig";
import { workingCopyRoot } from "../server/workingCopies/localWorkingCopyProvider";
import type { AgentSession } from "../shared/agentSession";
import { biffClient, isUnreachable } from "../cli/client";
import { forwardFeedback } from "./feedback";

/**
 * The OpenCode plugin. `/biff` starts a review of the working copy, and the plugin sends the
 * reader's comments into that conversation, even while the agent is busy.
 */
export default Plugin.define({
  id: "biff",
  async setup(ctx) {
    const stop = new AbortController();
    // Every call carries `stop.signal`, so unloading the plugin also ends outstanding long polls.
    const biff = biffClient(daemonOrigin).agentSessions;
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
            [
              "bun",
              cli,
              "review",
              "start",
              "--no-open",
              "--session",
              `opencode:${input.sessionID}`,
              ...args,
            ],
            { cwd: session.location.directory },
          );
          // The reader may be on a different device from the OpenCode service.
          const started: AgentSession & { url: string } = JSON.parse(output);
          const mobile = new URL(`/mobile/${started.id}`, started.url);
          await ctx.session.prompt({
            ...input.prompt,
            sessionID: input.sessionID,
            delivery: input.delivery,
            text: `Biff review ${started.id} is ready. Include [Mobile review](${mobile}) and [Full diff](${started.url}) in your response. Load the biff skill. Never start a Biff daemon. If the service restarts, reuse this review ID when it returns. Push delivery is active: do not run a wait loop or acknowledge feedback yourself. Posted feedback will arrive here automatically. Use biff review reply/refresh to respond in the UI.\n\n${input.prompt.text}`,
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
        // OpenCode can start in a subdirectory, and Biff registers working copies by their root.
        workingCopy ??= await workingCopyRoot(ctx.location.directory);
        const sessions = await biff.list.query({ workingCopy }, { signal: stop.signal });
        for (const session of sessions) watch(session);
      } catch (error) {
        // The plugin retries every ten seconds while the service is unavailable.
        if (!stop.signal.aborted && !isUnreachable(error)) console.error("Biff reconnect:", error);
      }
    }

    /**
     * Forward one agent session's feedback, unless this plugin already does. A reloaded plugin may
     * send a batch again, and its stable prompt ID lets OpenCode drop the repeat.
     */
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
        acknowledge: (version) =>
          biff.acknowledge.mutate({ id: session.id, version }, { signal: stop.signal }),
        deliver: (prompt) => ctx.session.prompt(prompt),
      })
        .catch((error: unknown) => {
          if (!stop.signal.aborted) console.error("Biff feedback delivery:", error);
        })
        .finally(() => watching.delete(session.id));
    }
  },
});
