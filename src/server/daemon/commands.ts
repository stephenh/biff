export interface CommandOptions {
  cwd?: string;
  input?: string;
  env?: Record<string, string>;
  allowedExitCodes?: number[];
  maxOutputBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** CLI tools that choose a billing account from the environment must opt in to each variable. */
  inheritEnv?: boolean;
}
export type RunCommand = (args: string[], options?: CommandOptions) => Promise<string>;

/** Run argv directly, keeping shell interpretation and authentication out of the SPA. */
export async function runCommand(args: string[], options: CommandOptions = {}): Promise<string> {
  options.signal?.throwIfAborted();
  const child = Bun.spawn(args, {
    cwd: options.cwd,
    maxBuffer: options.maxOutputBytes,
    env: {
      ...(options.inheritEnv === false ? {} : process.env),
      GH_PROMPT_DISABLED: "1",
      GH_PAGER: "cat",
      NO_COLOR: "1",
      ...options.env,
    },
    stdin: options.input === undefined ? "ignore" : new Blob([options.input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timeoutMs = options.timeoutMs ?? 60_000;
  function abort() {
    child.kill("SIGKILL");
  }
  options.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    abort();
  }, timeoutMs);
  try {
    const [output, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    options.signal?.throwIfAborted();
    if (timedOut) throw new Error(`${args[0]} timed out after ${timeoutMs / 1000} seconds`);
    if (options.maxOutputBytes && Buffer.byteLength(output) >= options.maxOutputBytes)
      throw new Error(`${args[0]} output exceeded ${options.maxOutputBytes} bytes`);
    if (code !== 0 && !options.allowedExitCodes?.includes(code))
      throw new Error(error.trim() || `${args[0]} exited with code ${code}`);
    return output;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}

/**
 * Run `work` for each item, with at most `limit` items in progress at once.
 *
 * Each of up to `limit` workers takes the next item as soon as it finishes one, so a slow item
 * holds up only its own worker. It waits for every worker to finish, then throws the first failure.
 * I.e. 10 items with a limit of 3 start 3 workers, which then share the other 7 items.
 */
export async function forEachLimited<T>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<void>,
): Promise<void> {
  // `next` is the index of the first item no worker has taken yet.
  let next = 0;
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        await work(items[index], index);
      }
    }),
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}
