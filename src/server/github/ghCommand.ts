import type { RunCommand } from "../daemon/commands";
import { errorMessage } from "../../shared/errors";

/** A failed PR metadata read can abort publication before gh sends the write. */
class GitHubReadError extends Error {}

/**
 * GraphQL variables for `gh api graphql`: strings go as `-f` raw fields, and numbers as `-F` typed
 * fields.
 *
 * I.e. `{ fields: { owner: "acme" }, typed: { number: 12 } }` sends `-f owner=acme -F number=12`,
 * and gh turns the typed `12` back into a number, so GitHub receives `$number` as the Int 12.
 */
export interface GraphqlVariables {
  fields?: Record<string, string>;
  typed?: Record<string, number>;
}

/**
 * Runs `gh api` for the GitHub client, owning retries, pagination and GraphQL errors.
 *
 * Reads retry transient failures; writes and mutations never retry, because GitHub may have
 * accepted them before the failure.
 */
export class GhCommand {
  constructor(private run: RunCommand) {}

  /**
   * Retry safe reads, not publication, with a small delay for transient gateway/server failures.
   *
   * Bound the entire request to three attempts. Rate limits and permission errors are not
   * transient server failures; leave them to the caller's cooldown rather than hammering GitHub.
   */
  async read(args: string[], operation = `Read GitHub ${args[2]}`): Promise<string> {
    // Attempts are numbered 0, 1 and 2; `attempt < 2` below means "a retry is left".
    // Whether to force HTTP/1.1 after a dropped connection. It is set at most once.
    let http1 = false;
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      try {
        // `gh` is a Go program; GODEBUG=http2client=0 turns off its HTTP/2 client,
        // keeping any GODEBUG settings already in the environment.
        return await this.run(
          args,
          http1
            ? { env: { GODEBUG: [process.env.GODEBUG, "http2client=0"].filter(Boolean).join(",") } }
            : undefined,
        );
      } catch (cause) {
        const message = errorMessage(cause);
        const serverFailure = /\bHTTP (500|502|503|504)\b/.test(message);
        // The first dropped connection retries at once over HTTP/1.1. That retry
        // uses up one of the three attempts. A second dropped connection fails.
        if (attempt < 2 && isConnectionError(cause) && !http1) {
          http1 = true;
          continue;
        }
        // A 5xx retries after 1000 * 2^attempt ms plus 0–249 ms of jitter: about
        // 1s after attempt 0 and 2s after attempt 1. Attempt 2 does not retry.
        if (attempt < 2 && serverFailure) {
          const delay = 1000 * 2 ** attempt + Math.floor(Math.random() * 250);
          console.warn("Retrying GitHub read", {
            operation,
            attempt: attempt + 1,
            elapsedMs: Date.now() - started,
            delayMs: delay,
            error: message,
          });
          // Pace read retries without holding a database transaction or a shared review lock.
          await Bun.sleep(delay);
          continue;
        }
        // Out of retries, or not a retryable failure (rate limits, permissions, 404s).
        // `elapsedMs` here and above times only the last attempt.
        if (serverFailure)
          console.warn("GitHub read failed", {
            operation,
            attempts: attempt + 1,
            elapsedMs: Date.now() - started,
            error: message,
          });
        if (isConnectionError(cause))
          throw new GitHubReadError(
            "GitHub connection was interrupted. Your saved notes are safe; retry to check GitHub.",
          );
        throw new GitHubReadError(`${operation}: ${message}`);
      }
    }
  }

  /** Read one REST resource as JSON, with `read`'s retries. */
  async get<T>(endpoint: string): Promise<T> {
    return JSON.parse(await this.read(["gh", "api", endpoint]));
  }

  /**
   * Read every page of a REST list, 100 items per page, as one list.
   *
   * `--slurp` wraps the pages in an outer array, which this flattens. I.e. pages
   * `[[a, b], [c]]` give `[a, b, c]`.
   */
  async pages<T>(endpoint: string): Promise<T[]> {
    const pages: T[][] = JSON.parse(
      await this.read([
        "gh",
        "api",
        `${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=100`,
        "--paginate",
        "--slurp",
      ]),
    );
    return pages.flat();
  }

  /** Run a GraphQL query with `read`'s retries, throwing any errors GitHub reports. */
  async graphql<T>(
    query: string,
    variables: GraphqlVariables = {},
    operation?: string,
  ): Promise<T | undefined> {
    const result: GraphqlResult<T> = JSON.parse(
      await this.read(["gh", "api", "graphql", ...graphqlArgs(query, variables)], operation),
    );
    return graphqlData(result);
  }

  /**
   * Run a query with every page that gh follows through `$endCursor`.
   *
   * Every page is checked for GraphQL errors, which GitHub reports with HTTP 200.
   * The whole paginated read gets `read`'s retries, and `operation` names it in errors.
   */
  async graphqlPages<T>(
    query: string,
    variables: GraphqlVariables = {},
    operation?: string,
  ): Promise<T[]> {
    const pages: GraphqlResult<T>[] = JSON.parse(
      await this.read(
        ["gh", "api", "graphql", "--paginate", "--slurp", ...graphqlArgs(query, variables)],
        operation,
      ),
    );
    return pages.map((page) => graphqlData(page)!);
  }

  /**
   * Send a REST write once, never retried, and return GitHub's JSON answer.
   *
   * JSON stdin preserves markdown, Unicode, newlines, and numeric line coordinates. A write
   * without a body, such as deleting a comment, sends no stdin. An empty answer, such as a
   * DELETE's 204, gives undefined.
   */
  async write<T>(
    endpoint: string,
    body: unknown,
    method: "POST" | "PATCH" | "DELETE" = "POST",
  ): Promise<T> {
    const args = ["gh", "api", endpoint, "--method", method];
    const answer =
      body === undefined
        ? await this.run(args)
        : await this.run([...args, "--input", "-"], { input: JSON.stringify(body) });
    // GitHub answers a DELETE with an empty 204, and the callers that delete ignore the answer.
    return answer ? JSON.parse(answer) : (undefined as T);
  }

  /** Send a GraphQL mutation once, never retried, throwing any errors GitHub reports. */
  async mutate<T>(query: string, variables: GraphqlVariables = {}): Promise<T | undefined> {
    const answer = await this.run(["gh", "api", "graphql", ...graphqlArgs(query, variables)]);
    return graphqlData(JSON.parse(answer) as GraphqlResult<T>);
  }
}

/**
 * Whether gh failed in transport, such as on a dropped connection.
 *
 * A transport failure doesn't say whether a write reached GitHub; an HTTP error such as 422 does.
 */
export function isConnectionError(cause: unknown): boolean {
  const message = errorMessage(cause);
  return /GitHub connection was interrupted|stream error:.*(?:CANCEL|INTERNAL_ERROR|REFUSED_STREAM)|HTTP\/2|connection reset|unexpected EOF|TLS handshake timeout|i\/o timeout|timeout awaiting response headers/i.test(
    message,
  );
}

/**
 * Whether a failed write may still have reached GitHub, so its outcome is unknown.
 *
 * A dropped connection, a 5xx from GitHub's gateway, or gh timing out can each follow a write that
 * GitHub accepted. A 4xx such as 422 means GitHub rejected the write.
 */
export function writeOutcomeUnknown(cause: unknown): boolean {
  if (cause instanceof GitHubReadError) return false;
  const message = errorMessage(cause);
  return (
    isConnectionError(cause) || /\bHTTP 5\d\d\b/.test(message) || /timed out after/.test(message)
  );
}

/** A GraphQL response. GitHub reports query errors here with HTTP 200, not as a failed request. */
interface GraphqlResult<T> {
  data?: T;
  errors?: { message: string }[];
}

/** Return a GraphQL response's data, or throw the errors GitHub reported instead. */
function graphqlData<T>(result: GraphqlResult<T>): T | undefined {
  if (result.errors?.length)
    throw new Error(result.errors.map((error) => error.message).join("; "));
  return result.data;
}

/** The `-f query=...` argument, then each raw field as `-f` and each typed field as `-F`. */
function graphqlArgs(query: string, variables: GraphqlVariables): string[] {
  const fields = Object.entries(variables.fields ?? {}).flatMap(([name, value]) => [
    "-f",
    `${name}=${value}`,
  ]);
  const typed = Object.entries(variables.typed ?? {}).flatMap(([name, value]) => [
    "-F",
    `${name}=${value}`,
  ]);
  return ["-f", `query=${query}`, ...fields, ...typed];
}
