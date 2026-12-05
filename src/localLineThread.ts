import type { ReviewMessage, ReviewThread } from "../shared/discussion";
import type { LineThread } from "./lineComments";

/**
 * Show a durable local thread in the shared line-comment UI.
 *
 * Local reviews and agent sessions name, place, and label the same threads differently, so the
 * caller chooses those. Only messages from somebody other than the reader need reading.
 */
export function localLineThread(
  entry: ReviewThread,
  options: {
    id: string;
    location: LineThread["location"];
    outdated?: boolean;
    /** Whether the reader may resolve and reopen the thread. */
    canResolve: boolean;
    author(message: ReviewMessage): string;
  },
): LineThread {
  return {
    id: options.id,
    location: options.location,
    outdated: options.outdated,
    resolved: entry.resolved,
    canResolve: options.canResolve,
    canReopen: options.canResolve,
    readKeys: entry.messages
      .filter((message) => message.author !== "user")
      .map((message) => `local:${message.id}`),
    comments: entry.messages.map((message) => ({
      id: message.sequence,
      readKey: `local:${message.id}`,
      own: message.author === "user",
      body: message.body,
      user: { login: options.author(message) },
      html_url: message.published?.url ?? "",
    })),
  };
}
