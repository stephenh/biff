import { useState } from "react";
import { useLocation } from "wouter";
import { ActivityStatus } from "../resources/ActivityStatus";
import { trpc } from "../resources/trpc";

/** Open any GitHub PR by pasting its URL, and keep it in the inbox afterwards. */
export function OpenPullRequestForm() {
  const [, navigate] = useLocation();
  const [prUrl, setPrUrl] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/.*)?$/.exec(
    prUrl.trim(),
  );
  const path = match ? `/pr/${match[1]}/${match[2]}/${match[3]}` : undefined;

  /** Remember URL-opened reviews before navigating so they survive the next inbox refresh. */
  async function openPR() {
    if (!match || !path || busy) return;
    setBusy(true);
    setError("");
    try {
      await trpc.inbox.track.mutate({
        pr: { repo: `${match[1]}/${match[2]}`, number: Number(match[3]) },
      });
      navigate(path);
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
      <ActivityStatus
        label="Open PR from URL"
        loading={busy}
        error={error}
        retry={() => void openPR()}
      />
      <input
        aria-label="GitHub PR URL"
        placeholder="Or paste any GitHub PR URL…"
        value={prUrl}
        onChange={(event) => setPrUrl(event.target.value)}
      />
      {path && (
        <button type="submit" disabled={busy}>
          Open PR
        </button>
      )}
    </form>
  );
}
