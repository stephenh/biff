import { useState } from "react";
import { useLocation } from "wouter";
import { githubPullRequest } from "../../../shared/reviews/reviewAliases";
import { useActivity } from "../../resources/activity";
import { trpc } from "../../resources/trpc";

/** Open any GitHub PR by pasting its URL, and keep it in the inbox afterwards. */
export function OpenPullRequestForm() {
  const [, navigate] = useLocation();
  const [prUrl, setPrUrl] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pr = githubPullRequest(prUrl);
  useActivity({ label: "Open PR from URL", loading: busy, error, retry: () => void openPR() });

  /** Remember URL-opened reviews before navigating so they survive the next inbox refresh. */
  async function openPR() {
    if (!pr || busy) return;
    setBusy(true);
    setError("");
    try {
      await trpc.inbox.track.mutate({ pr });
      navigate(`/pr/${pr.repo}/${pr.number}`);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="register-form"
      onSubmit={(event) => {
        event.preventDefault();
        void openPR();
      }}
    >
      <input
        aria-label="GitHub PR URL"
        placeholder="Or paste any GitHub PR URL…"
        value={prUrl}
        onChange={(event) => setPrUrl(event.target.value)}
      />
      {pr && (
        <button type="submit" disabled={busy}>
          Open PR
        </button>
      )}
    </form>
  );
}
