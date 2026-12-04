import { reviewAlias, type AliasedReview } from "../shared/reviewAlias";

const pullRequestPath = /\/api\/github\/pr\/([^/:]+)\/([^/:]+)\/(\d+)/g;
const workspacePath = /\/api\/workspaces\/([^/:]+)\/changes\/([^/:]+)/g;
const activeTimePrefix = "biff-active-time:";

/**
 * Rename browser data that older releases keyed by API path, so unsent drafts survive the move to aliases.
 *
 * Drafts, submission IDs, and the active-time outbox used to name a review by the API path that served it.
 * They now use its alias. I.e. `biff:review-current:/api/github/pr/Acme/App/12` becomes
 * `biff:review-current:acme/app/12`, and `/api/workspaces/ws1/changes/<id>` becomes `jj/ws1/<id>`.
 *
 * This runs on every page load, so it also renames what a tab still running an older release writes later.
 * When both keys exist, the alias key wins: it was written by this release, after the first migration.
 */
export function migrateBrowserStorage(storage: Storage = localStorage): void {
  // Collect keys first, because renaming shifts localStorage indexes.
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(
    (key): key is string => key !== null,
  );
  for (const key of keys) {
    const value = storage.getItem(key);
    if (value === null) continue;
    if (key.startsWith(activeTimePrefix)) migrateActiveTime(storage, key, value);
    else if (key.includes("/api/")) {
      const renamed = key.replace(pullRequestPath, prAlias).replace(workspacePath, localAlias);
      if (renamed === key) continue;
      if (storage.getItem(renamed) === null) storage.setItem(renamed, value);
      storage.removeItem(key);
    }
  }
}

/** Outbox entries stored the review's API path; they now store the review itself, which flushing sends. */
function migrateActiveTime(storage: Storage, key: string, value: string): void {
  try {
    const entry = JSON.parse(value) as { endpoint?: unknown; segment?: unknown };
    if (typeof entry.endpoint !== "string") return;
    const review = legacyReview(entry.endpoint);
    if (review) storage.setItem(key, JSON.stringify({ review, segment: entry.segment }));
    // An unrecognized path could never be delivered, so drop it rather than retry it for a week.
    else storage.removeItem(key);
  } catch {
    // The tracker discards malformed entries itself.
  }
}

/** The review an old API path named, such as `/api/github/pr/acme/app/12`. */
function legacyReview(path: string): AliasedReview | undefined {
  const pr = /^\/api\/github\/pr\/([^/]+)\/([^/]+)\/(\d+)$/.exec(path);
  if (pr)
    return {
      repo: `${decodeURIComponent(pr[1])}/${decodeURIComponent(pr[2])}`,
      number: Number(pr[3]),
    };
  const local = /^\/api\/workspaces\/([^/]+)\/changes\/([^/]+)$/.exec(path);
  if (local) return { workspace: decodeURIComponent(local[1]), id: decodeURIComponent(local[2]) };
}

/** `String.replace` callback for `pullRequestPath`. */
function prAlias(_match: string, owner: string, name: string, number: string): string {
  return reviewAlias({
    repo: `${decodeURIComponent(owner)}/${decodeURIComponent(name)}`,
    number: Number(number),
  });
}

/** `String.replace` callback for `workspacePath`. */
function localAlias(_match: string, workspace: string, id: string): string {
  return reviewAlias({ workspace: decodeURIComponent(workspace), id: decodeURIComponent(id) });
}
