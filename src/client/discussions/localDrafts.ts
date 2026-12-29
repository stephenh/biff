import { useLayoutEffect, useRef, useState } from "react";
import type { ReviewLine, ReviewThread } from "../../shared/discussions/discussion";
import { isJsonObject, readJson, writeJson } from "../resources/browserStorage";
import { useStableCallback } from "../ui/reactHooks";
import type { CommentSelection } from "./lineComments";

interface Submission {
  body: string;
  id: string;
}

interface LocalDraft {
  activityKey: string;
  body: string;
  error: string;
  edit(body: string): void;
  submit(): Submission;
  acknowledge(submission: Submission): boolean;
}

const prefix = "biff-local-comment:";
const privateSuffix = ":ai";
// The browser sends storage events only to other tabs. Notify this tab directly too.
const listeners = new Set<(key: string) => void>();

/** Replies follow the thread ID. New drafts follow the selected line. */
export function localDraftKey(
  reviewId: string | undefined,
  selection: CommentSelection,
  insight = false,
): string {
  // Keep the original field order and omit extra anchor fields so existing drafts still open.
  const { path, line, side } = selection.line;
  const target = selection.threadId?.slice("local:".length) ?? JSON.stringify({ path, line, side });
  return `${prefix}${reviewId}:${target}${insight ? privateSuffix : ""}`;
}

/** A draft on replaced code still needs a new line after the reader closes the dialog. */
export function draftNeedsLine(key: string): boolean {
  return readJson(`${key}:needsLine`, (value): value is true => value === true) === true;
}

/**
 * Keep private questions reachable from the comment shortcut until the reader sends or clears them.
 * Only a new question belongs to one comparison. Follow-ups remain reachable through the thread.
 */
export function useQuestionDrafts(
  prAlias: string | undefined,
  snapshot: { baseCommitId?: string; commitId?: string },
): {
  key(line: ReviewLine): string;
  hasDraft(line: ReviewLine): boolean;
  hasUnsentQuestion: boolean;
} {
  const comparison = prAlias && `${prAlias}:${snapshot.baseCommitId}:${snapshot.commitId}`;
  // Follow-ups use the review's ID, so this prefix leaves them out.
  const questions = useStoredDrafts(comparison && `${prefix}${comparison}:`, privateSuffix);

  function key(line: ReviewLine) {
    return localDraftKey(comparison, { line }, true);
  }

  return {
    key,
    hasDraft: (line) => questions.has(key(line)),
    hasUnsentQuestion: Boolean(comparison && questions.size),
  };
}

/** The line of an unsent new comment on a local review, or undefined when there is none. */
export function useUnsentLine(reviewId: string | undefined): ReviewLine | undefined {
  // Only a new comment depends on its line number. A reply follows its thread to the new diff.
  // A new comment's key ends with its line as JSON, I.e. `{"path":"a.ts","line":1,"side":"RIGHT"}`.
  // A reply's key ends with its thread's ID.
  const start = `${prefix}${reviewId}:`;
  const [key] = useStoredDrafts(reviewId && `${start}{`, "}");
  return key === undefined ? undefined : (JSON.parse(key.slice(start.length)) as ReviewLine);
}

/**
 * The keys in localStorage that start with `start`, end with `end`, and hold nonblank text.
 *
 * `end` leaves out the separate keys for submission IDs and line changes. Without a `start`, the set
 * is empty.
 */
function useStoredDrafts(start: string | undefined, end: string): ReadonlySet<string> {
  const [drafts, setDrafts] = useState(() => new Set<string>());

  useLayoutEffect(() => {
    if (!start) return setDrafts(new Set());

    function matches(key: string) {
      return key.startsWith(start!) && key.endsWith(end);
    }

    // Scan localStorage once per `start`. Later notifications identify the changed draft.
    try {
      const keys = Object.keys(localStorage).filter((key) => matches(key) && hasDraft(key));
      setDrafts(new Set(keys));
    } catch {
      // If the browser blocks storage, Biff can't check for saved drafts.
      setDrafts(new Set());
    }

    /** Update just the changed line. Typing more text in an existing draft leaves the set unchanged. */
    function update(key: string) {
      if (!matches(key)) return;
      const present = hasDraft(key);
      setDrafts((current) => {
        if (current.has(key) === present) return current;
        const next = new Set(current);
        if (present) next.add(key);
        else next.delete(key);
        return next;
      });
    }

    function stored(event: StorageEvent) {
      // localStorage.clear() reports a null key.
      if (event.key === null) setDrafts(new Set());
      else update(event.key);
    }

    listeners.add(update);
    window.addEventListener("storage", stored);
    return () => {
      listeners.delete(update);
      window.removeEventListener("storage", stored);
    };
  }, [start, end]);
  return drafts;
}

/** Keep the open composer and its retry attached to the draft as the code moves. */
export function useLocalDraft(
  target: {
    draftKey: string;
    thread?: ReviewThread;
    initialBody?: string;
    locating?: boolean;
    choosing?: boolean;
    outdated: boolean;
  },
  busy: boolean,
): LocalDraft {
  // Retry belongs to the same Activity entry even when the draft moves to another storage key.
  const [activityKey] = useState(target.draftKey);
  const [key, setKey] = useState(target.draftKey);
  const [initialStored] = useState(() => readBody(key));
  const [body, setBody] = useState(
    () => initialStored || (!target.thread ? target.initialBody : "") || "",
  );
  const [error, setError] = useState("");
  // Start from `initialStored` because `initialBody` is not in localStorage yet. If an edit
  // fails to save, this ref keeps the last saved text so `clearDraft` compares against storage.
  const storedBody = useRef(initialStored);
  const submission = useRef<Submission | undefined>(undefined);

  // Reopening the same line number must not silently accept replacement code.
  useLayoutEffect(() => {
    if (target.thread || target.locating || target.choosing) return;
    // Another tab may have replaced the draft while Biff was locating it.
    if (readBody(key) === storedBody.current)
      writeJson(`${key}:needsLine`, target.outdated && storedBody.current ? true : undefined);
  }, [
    key,
    target.thread,
    target.locating,
    target.choosing,
    target.outdated,
    Boolean(storedBody.current),
  ]);

  // Keep the old key during a save so its response clears the right draft. Leave any
  // draft at the destination intact, even when the reader explicitly chose that line.
  useLayoutEffect(() => {
    const next = target.draftKey;
    if (busy || target.locating || target.outdated || next === key) return;
    try {
      if (localStorage.getItem(next)) return;
      // After a reload, only the saved submission can identify an earlier attempt.
      const retry = submission.current ?? readJson(`${key}:submission`, isSubmission);
      if (retry?.body === body) localStorage.setItem(`${next}:submission`, JSON.stringify(retry));
      if (body) saveBody(next, body);
      clearDraft(key, storedBody.current);
      storedBody.current = body;
      setKey(next);
    } catch {
      setError("Draft could not be saved in this browser. Keep the dialog open until saving.");
    }
  }, [key, target.draftKey, target.locating, target.outdated, busy, body]);

  /** Keep edits in the open composer even when the browser runs out of space. */
  function edit(value: string) {
    setBody(value);
    try {
      saveBody(key, value);
      storedBody.current = value;
      setError("");
    } catch {
      setError("Draft could not be saved in this browser. Keep the comment open until saving.");
    }
  }

  /** Reuse the submission ID for unchanged text so a retry saves the message only once. */
  function submit(): Submission {
    const saved = readJson(`${key}:submission`, isSubmission);
    if (submission.current?.body !== body)
      submission.current = saved?.body === body ? saved : { id: crypto.randomUUID(), body };
    const attempt = submission.current;
    // Storage may have been full on the first attempt. Save the ID again so it survives a reload.
    // Keep another tab's ID if it saved different text here.
    if (saved?.id !== attempt.id && readBody(key) === body) writeJson(`${key}:submission`, attempt);
    return attempt;
  }

  // A retry sends the original request, but must clear the draft at its current location.
  const acknowledge = useStableCallback((attempt: Submission) => {
    if (submission.current !== attempt || body !== attempt.body) return false;
    submission.current = undefined;
    setBody("");
    try {
      clearDraft(key, storedBody.current);
    } catch {
      // The server saved the message. A browser cleanup failure must not offer Retry.
    }
    return true;
  });

  return { activityKey, body, error, edit, submit, acknowledge };
}

/**
 * Only nonblank text can block an update to a PR or an agent review, or change how the comment
 * shortcut opens a line.
 */
function hasDraft(key: string): boolean {
  return Boolean(readBody(key).trim());
}

/** Restore the raw text. Biff keeps the retry and location data in separate keys. */
function readBody(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

/** Notify this tab only after the browser accepts the edit. */
function saveBody(key: string, body: string) {
  localStorage.setItem(key, body);
  listeners.forEach((listener) => listener(key));
}

/** Remove the saved draft and its retry and location information together. */
function clearDraft(key: string, storedBody: string) {
  // Another tab may have replaced the text while this one waited for a reply or a new snapshot.
  if (localStorage.getItem(key) !== storedBody) return;
  localStorage.removeItem(key);
  localStorage.removeItem(`${key}:submission`);
  localStorage.removeItem(`${key}:needsLine`);
  listeners.forEach((listener) => listener(key));
}

/** Check that the saved submission contains both an ID and the message text. */
function isSubmission(value: unknown): value is Submission {
  return isJsonObject(value) && typeof value.id === "string" && typeof value.body === "string";
}
