import type { Conversation, DiscussionComment } from "../shared/types";
import { latestVersion, useResource, resourceLabel } from "./api";
import type { PullRequestRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";

/** Refresh discussion without replacing an open thread or its composer with loading state. */
export function useConversation(pr: PullRequestRef) {
  const alias = reviewAlias(pr);
  const resource = useResource<Conversation>(
    {
      key: `${alias}/conversation`,
      label: resourceLabel("Load GitHub comments", pr),
      cached: (signal, refresh) => trpc.pr.conversation.query({ pr, refresh }, { signal }),
    },
    { reconcile: latestVersion },
  );

  /** Show a comment GitHub just accepted, without waiting for the next read to include it. */
  function addComment(kind: "comments" | "inline", comment: DiscussionComment) {
    resource.setData(
      (current) =>
        current && {
          ...current,
          [kind]: [...current[kind].filter((entry) => entry.id !== comment.id), comment],
        },
    );
  }

  return { ...resource, addComment };
}
