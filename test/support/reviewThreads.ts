import type { HunkIdentity } from "../../src/shared/diffs/hunkIdentity";
import type { ReviewThread } from "../../src/shared/reviews/reviewThreads";

/**
 * Build a thread at the hunk's `newLine`, or at file.ts:1 without a hunk.
 * The default reader message uses `body`. Pass `messages` to replace it.
 * Give siblings distinct IDs so their default messages also have distinct IDs.
 */
export function newReviewThread(
  options: {
    id?: string;
    kind?: ReviewThread["kind"];
    hunk?: HunkIdentity;
    humanChangeVersion?: number;
    body?: string;
    messages?: ReviewThread["messages"];
    commitId?: string;
    excerpt?: string;
  } = {},
): ReviewThread {
  const { id = "thread", hunk, body = "Question", excerpt = "after();" } = options;
  const line = hunk?.newLine ?? 1;
  return {
    id,
    kind: options.kind ?? "biff",
    resolved: false,
    humanChangeVersion: options.humanChangeVersion ?? 0,
    anchor: {
      path: hunk?.path ?? "file.ts",
      side: "RIGHT",
      line,
      endLine: line,
      commitId: options.commitId ?? "head",
      excerpt,
    },
    hunk: hunk && { hunk, offset: 0, text: excerpt },
    messages: options.messages ?? [
      { id: `${id}-message`, author: "user", body, sequence: 1, createdAt: "today" },
    ],
  };
}
