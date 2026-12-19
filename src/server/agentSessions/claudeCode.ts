import { runCommand, type RunCommand } from "../daemon/commands";

/**
 * Run the user's Claude Code installation with its own subscription login.
 *
 * Check the same environment and settings for both invocations. In particular, an inherited
 * Anthropic API key or cloud provider configuration must never change how a question is billed.
 * Biff supplies the conversation, so the CLI needn't keep its own copy or pick a session by cwd.
 */
export async function askClaude(
  cwd: string,
  prompt: string,
  signal: AbortSignal,
  run: RunCommand = runCommand,
): Promise<{ body: string }> {
  const env: Record<string, string> = {};
  for (const key of [
    "HOME",
    "PATH",
    "USER",
    "LANG",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "CLAUDE_CONFIG_DIR",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
  ]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  const options = { cwd, signal, env, inheritEnv: false };
  const cli = ["claude", "--safe-mode", "--restricted"];
  const auth = JSON.parse(
    await run([...cli, "auth", "status", "--json"], { ...options, allowedExitCodes: [1] }),
  );
  if (
    !auth?.loggedIn ||
    auth.authMethod !== "claude.ai" ||
    auth.apiProvider !== "firstParty" ||
    !auth.subscriptionType
  )
    throw new Error("Sign in to Claude Code with your subscription using claude auth login.");

  const output = await run(
    [
      ...cli,
      "-p",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--strict-mcp-config",
      "--tools",
      "Read,Grep,Glob",
      "--permission-mode",
      "dontAsk",
    ],
    { ...options, input: prompt, timeoutMs: 10 * 60_000, allowedExitCodes: [1] },
  );
  // Claude can put provider errors in a JSON result even when the process exits successfully.
  if (!output.trim())
    throw new Error("Claude Code exited without an answer. Check your CLI version and login.");
  const result = JSON.parse(output);
  if (result?.is_error)
    throw new Error(String(result.result || "Claude Code failed").slice(0, 1000));
  if (typeof result?.result !== "string" || !result.result.trim())
    throw new Error("Claude Code returned no answer.");
  return { body: result.result };
}
