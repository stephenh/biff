import type { Conversation, GitHubComment } from "../../shared/discussions/githubComments";
import { useResource, resourceLabel } from "../resources/resource";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { trpc } from "../resources/trpc";

/** Refresh discussion without replacing an open thread or its composer with loading state. */
export function useConversation(pr: PullRequestRef) {
  const alias = reviewAlias(pr);
  const resource = useResource<Conversation>({
    key: `${alias}/conversation`,
    label: resourceLabel("Load GitHub comments", pr),
    cached: (signal, refresh) => trpc.pr.conversation.query({ pr, refresh }, { signal }),
  });

  /** Show a comment GitHub just accepted, without waiting for the next read to include it. */
  function addComment(kind: "comments" | "inline", comment: GitHubComment) {
    resource.setData((current) => {
      // A fast post can finish before the first conversation read.
      const data = current ?? { comments: [], inline: [], reviews: [] };
      // A poll that beat the receipt may already include permissions or a later edit.
      if (data[kind].some((entry) => entry.id === comment.id)) return data;
      return { ...data, [kind]: [...data[kind], comment] };
    });
  }

  return { ...resource, addComment };
}
