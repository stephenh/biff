import { useEffect, useLayoutEffect, useRef } from "react";
import type { ReviewLine } from "../../shared/discussions/discussion";
import { reviewFileRoute } from "./fileRoute";
import type { ReviewNavigationTarget } from "./viewerNavigation";
import { useStableCallback } from "../ui/reactHooks";

/** Where a review opens, read once from its URL, its browser entry and this tab's saved cursor. */
export interface ReviewOpening {
  /** The review's path without the file suffix, such as `/pr/owner/repo/12`. */
  base?: string;
  /** The URL's query, such as `?rev=@-`, which belongs to the review's identity. */
  search: string;
  /** The file to open: the one the URL names, or the first. */
  fileIndex: number;
  /** The file the URL names, if any. The review stays in it instead of resuming in another. */
  routeFile?: number;
  /** A line to restore: the entry's last line, the URL's `#R12` anchor, or the saved cursor. */
  line?: ReviewLine;
}

interface NavigationOptions {
  opening: ReviewOpening;
  files: readonly { name: string }[];
  routeNames: readonly string[];
  /** The open file's path. Reading into another file updates the URL without a history entry. */
  path: string;
  /** Search previews must not touch the origin entry's URL or its remembered line. */
  searchOpen: boolean;
  onNavigate: (target: ReviewNavigationTarget) => void;
}

// The browser owns the timeline. Only its entries' latest reading coordinates live here.
const positions = new Map<string, { scope: string; target: ReviewNavigationTarget }>();
const stateKey = "biffNavigationId";

/**
 * Read where a review opens, from the current URL and browser entry.
 *
 * Browser traversal back to an entry restores the line it was last read at. A new tab or reload
 * uses the URL's line anchor, and without one, the cursor this tab last saved for the same file.
 */
export function readReviewOpening(
  files: readonly { name: string }[],
  routeNames: readonly string[],
): ReviewOpening {
  const route = reviewFileRoute(window.location.pathname);
  const search = window.location.search;
  const fileIndex = Math.max(0, routeNames.indexOf(route?.file ?? ""));
  const routeFile = route?.file === undefined ? undefined : fileIndex;
  const scope = route ? `${route.base}${search}` : undefined;
  const opening = { base: route?.base, search, fileIndex, routeFile };
  const line =
    readTarget({ opening, files, routeNames })?.line ??
    readReviewPosition(scope, routeFile === undefined ? undefined : files[fileIndex]?.name);
  return { ...opening, line };
}

/**
 * Checkpoint intentional jumps while keeping ordinary reading out of browser history.
 *
 * Entry IDs survive SPA unmounts, but coordinates deliberately do not survive reloads.
 * The URL remains a shareable jump anchor, not a live cursor display. This tab's last shown cursor
 * also goes to sessionStorage, so a reload of the same file URL returns to it.
 */
export function useReviewNavigation(options: NavigationOptions) {
  const opening = options.opening;
  const scope = `${opening.base ?? ""}${opening.search}`;
  const entryId = useRef(readEntryId());
  const writing = useRef(false);
  const lastLocation = useRef(locationKey());

  const locationChanged = useStableCallback(() => {
    if (writing.current) return;
    const next = locationKey();
    // A hash traversal emits both events. Restoring twice can race the first
    // restore's row remap while expanded context is being collapsed.
    if (lastLocation.current === next) return;
    lastLocation.current = next;
    if (!inScope(options)) return;
    entryId.current = readEntryId();
    const target = readTarget(options);
    if (target) options.onNavigate(target);
  });

  useLayoutEffect(() => {
    if (!inScope(options)) return;
    ensureEntry();
    // Wouter publishes its push/replace calls as events; native traversal also
    // needs popstate even when only the hash or entry ID changed.
    const events = ["popstate", "pushState", "replaceState", "hashchange"];
    for (const event of events) window.addEventListener(event, locationChanged);
    return () => {
      for (const event of events) window.removeEventListener(event, locationChanged);
    };
  }, [scope, locationChanged]);

  useEffect(() => {
    // Search previews must not replace the origin entry's file URL.
    if (!options.searchOpen) syncFile(options.path);
  }, [options.path, options.routeNames, options.searchOpen]);

  /** Save the line the viewport shows, for Back to this entry and for a reload of this tab. */
  function showed(line: ReviewLine) {
    if (opening.base) saveReviewPosition(scope, line);
    if (!options.searchOpen) remember({ path: options.path, line });
  }

  /**
   * Remember the cursor's line for this history entry, without changing the URL or the Forward
   * history.
   */
  function remember(target: ReviewNavigationTarget) {
    if (!inScope(options) || entryId.current !== readEntryId() || !entryId.current) return;
    positions.set(entryId.current, { scope, target });
  }

  /** Replace the exact origin, then add just one destination to native history. */
  function jump(target: ReviewNavigationTarget, origin: ReviewNavigationTarget) {
    if (!inScope(options)) return;
    ensureEntry();
    remember(origin);
    write(origin, true);
    entryId.current = crypto.randomUUID();
    positions.set(entryId.current, { scope, target });
    write(target, false);
  }

  /** Incidental cross-file reading updates the file URL, never the history length. */
  function syncFile(path: string) {
    if (!inScope(options)) return;
    const route = reviewFileRoute(window.location.pathname);
    const fileIndex = options.files.findIndex((file) => file.name === path);
    if (fileIndex < 0 || route?.file === options.routeNames[fileIndex]) return;
    ensureEntry();
    write({ path }, true);
  }

  /** Adopt an unowned browser entry without replacing other features' history state. */
  function ensureEntry() {
    entryId.current = readEntryId() ?? crypto.randomUUID();
    if (readEntryId()) return;
    writing.current = true;
    try {
      window.history.replaceState({ ...window.history.state, [stateKey]: entryId.current }, "");
    } finally {
      lastLocation.current = locationKey();
      writing.current = false;
    }
  }

  /**
   * Write the file and line to the URL.
   *
   * The viewer already moved, so this URL change must not move it again.
   */
  function write(target: ReviewNavigationTarget, replace: boolean) {
    const fileIndex = options.files.findIndex((file) => file.name === target.path);
    if (fileIndex < 0) return;
    const anchor = target.line
      ? `#${target.line.side === "LEFT" ? "L" : "R"}${target.line.line}`
      : "";
    const url = `${opening.base}/f/${encodeURIComponent(options.routeNames[fileIndex])}${opening.search}${anchor}`;
    writing.current = true;
    try {
      const state = replace ? window.history.state : null;
      window.history[replace ? "replaceState" : "pushState"](
        { ...state, [stateKey]: entryId.current },
        "",
        url,
      );
    } finally {
      lastLocation.current = locationKey();
      writing.current = false;
    }
  }

  return { showed, jump };
}

/**
 * Whether the URL still names this viewer's review and comparison, so an old viewer still mounted
 * leaves history alone.
 */
function inScope(options: Pick<NavigationOptions, "opening">): boolean {
  return (
    Boolean(options.opening.base) &&
    reviewFileRoute(window.location.pathname)?.base === options.opening.base &&
    window.location.search === options.opening.search
  );
}

/** Ignore foreign or malformed history state. */
function readEntryId(): string | undefined {
  const state: unknown = window.history.state;
  if (
    state &&
    typeof state === "object" &&
    stateKey in state &&
    typeof state[stateKey] === "string"
  )
    return state[stateKey];
}

/** Same-URL entries are distinct, but popstate and hashchange can describe the same entry. */
function locationKey(): string {
  return JSON.stringify([window.location.href, readEntryId()]);
}

/** Memory wins on traversal; a new tab or reload uses the explicit URL coordinate. */
function readTarget(
  options: Pick<NavigationOptions, "opening" | "files" | "routeNames">,
): ReviewNavigationTarget | undefined {
  if (!inScope(options)) return;
  const scope = `${options.opening.base ?? ""}${options.opening.search}`;
  const id = readEntryId();
  const saved = id ? positions.get(id) : undefined;
  if (saved?.scope === scope) return saved.target;
  const route = reviewFileRoute(window.location.pathname);
  const fileIndex = options.routeNames.indexOf(route?.file ?? "");
  const path = options.files[fileIndex]?.name;
  if (!path) return;
  const match = /^#([LR])([1-9]\d*)$/.exec(window.location.hash);
  if (!match) return { path };
  const line = Number(match[2]);
  if (!Number.isSafeInteger(line)) return { path };
  return { path, line: { path, line, side: match[1] === "L" ? "LEFT" : "RIGHT" } };
}

/** Restore only the explicit file URL, never a different file or comparison. */
function readReviewPosition(
  scope: string | undefined,
  path: string | undefined,
): ReviewLine | undefined {
  if (!scope || !path) return;
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(`biff:position:${scope}`) ?? "null");
    if (
      !saved ||
      typeof saved !== "object" ||
      !("path" in saved) ||
      saved.path !== path ||
      !("line" in saved) ||
      typeof saved.line !== "number" ||
      !Number.isSafeInteger(saved.line) ||
      saved.line < 1 ||
      !("side" in saved) ||
      (saved.side !== "LEFT" && saved.side !== "RIGHT")
    )
      return;
    return { path, line: saved.line, side: saved.side };
  } catch {
    /* Browser storage is optional for the reading cursor. */
  }
}

/** Save the cursor's line for this review in sessionStorage, so this tab reopens it there. */
function saveReviewPosition(scope: string, line: ReviewLine) {
  try {
    sessionStorage.setItem(`biff:position:${scope}`, JSON.stringify(line));
  } catch {
    /* Browser storage is optional for the reading cursor. */
  }
}
