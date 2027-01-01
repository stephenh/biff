import { Plugin } from "@opencode/plugin";
import { resolve } from "node:path";
import { runCommand } from "../server/daemon/commands";
import { daemonOrigin } from "../server/daemon/daemonConfig";
import {
  openCodeConversation,
  openCodePrefix,
  type AgentSession,
  type SessionSummary,
} from "../shared/agentSessions/agentSessions";
import { biffClient, isUnreachable } from "../cli/client";
import { forwardFeedback } from "./feedback";

/**
 * The OpenCode plugin. It sends the reader's comments into the agent's conversation, even while the
 * agent is busy. The review can come from `/biff`, or from an agent that ran `biff review start`.
 */
export default Plugin.define({
  id: "biff",
  async setup(ctx) {
    const stop = new AbortController();
    // Every call carries `stop.signal`, so unloading the plugin also ends outstanding long polls.
    const biff = biffClient(daemonOrigin).agentSessions;
    const watching = new Set<string>();
    const cli = resolve(import.meta.dir, "../cli/biff.ts");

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
              `${openCodePrefix}${input.sessionID}`,
              ...args,
            ],
            { cwd: session.location.directory },
          );
          // The reader may be on a different device from the OpenCode service.
          const started: AgentSession & { url: string; mobileUrl: string } = JSON.parse(output);
          await ctx.session.prompt({
            ...input.prompt,
            sessionID: input.sessionID,
            delivery: input.delivery,
            text: `Biff review ${started.id} is ready. Include [Mobile review](${started.mobileUrl}) and [Full diff](${started.url}) in your response. Load the biff skill. Never start a Biff daemon. If the service restarts, reuse this review ID when it returns. Push delivery is active: do not run a wait loop or acknowledge feedback yourself. Posted feedback will arrive here automatically. Use biff review reply/refresh to respond in the UI.\n\n${input.prompt.text}`,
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

    /**
     * Watch each agent session that belongs to one of this plugin's conversations.
     *
     * It finds sessions that an agent started with `biff review start`, and reconnects to active ones
     * after a daemon or plugin restart.
     */
    async function restore() {
      try {
        const sessions = await biff.list.query(undefined, { signal: stop.signal });
        for (const session of sessions)
          if (!watching.has(session.id) && (await ownsConversation(session))) watch(session);
      } catch (error) {
        // The plugin retries every ten seconds while the service is unavailable.
        if (!stop.signal.aborted && !isUnreachable(error)) console.error("Biff reconnect:", error);
      }
    }

    /**
     * Whether the session's conversation runs in this plugin's directory.
     *
     * OpenCode loads this plugin once per directory, and only the copy in the conversation's directory
     * forwards its feedback. The review's working copy doesn't decide this, because an agent can
     * review a working copy outside its own directory.
     */
    async function ownsConversation(session: SessionSummary): Promise<boolean> {
      const sessionID = openCodeConversation(session.agentSession);
      if (!sessionID) return false;
      try {
        const conversation = await ctx.session.get({ sessionID });
        return conversation.location.directory === ctx.location.directory;
      } catch (error) {
        // A deleted conversation, or one on another OpenCode server, isn't found. Report any other
        // failure, because the reader's comments wait until `restore` succeeds in a later attempt.
        const missing = (error as { _tag?: string })._tag === "SessionNotFoundError";
        if (!missing) console.error("Biff conversation lookup:", error);
        return false;
      }
    }

    /**
     * Forward one agent session's feedback, unless this plugin already does. A reloaded plugin may
     * send a batch again, and its stable prompt ID lets OpenCode drop the repeat.
     */
    function watch(session: SessionSummary) {
      if (watching.has(session.id) || stop.signal.aborted) return;
      watching.add(session.id);
      void forwardFeedback({
        session,
        signal: stop.signal,
        read: () => biff.wait.query({ id: session.id }, { signal: stop.signal }),
        acknowledge: (version) =>
          biff.acknowledge.mutate({ id: session.id, version }, { signal: stop.signal }),
        // A synthetic message reaches the agent like a prompt, but the conversation shows only its
        // description. A prompt would fill the reader's screen with the threads' JSON.
        deliver: (prompt) => ctx.session.synthetic(prompt),
      })
        .catch((error: unknown) => {
          if (!stop.signal.aborted) console.error("Biff feedback delivery:", error);
        })
        .finally(() => watching.delete(session.id));
    }
  },
});
