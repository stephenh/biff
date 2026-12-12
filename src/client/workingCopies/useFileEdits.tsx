import { useEffect, useRef, useState, type ReactNode } from "react";
import type { WorkingFile } from "../../shared/workingCopies/workingCopies";
import { matchesShortcut, registerShortcuts, type Shortcut } from "../app/shortcuts";
import { activities } from "../resources/activity";
import { activityKeys } from "../resources/activityKeys";
import { backgroundWrite } from "../resources/backgroundWrite";
import { trpc } from "../resources/trpc";

/** An edit the server did not write, because the file on disk no longer matched the diff. */
interface Conflict {
  /** The failed write's Activity entry, which resolving the conflict replaces or removes. */
  id: string;
  path: string;
  /** The reader's text, kept until they overwrite the file with it or discard it. */
  contents: string;
  /** The file as it is on disk. */
  current: WorkingFile;
}

/** A saved edit that Mod+Z can revert while the file still has the contents with `hash`. */
interface SavedEdit {
  path: string;
  before: string;
  hash: string;
}

const undoShortcuts: Shortcut[] = [{ keys: "Mod+z", description: "Undo the last saved file edit" }];

/**
 * Save working-copy files the reader edited in the diff.
 *
 * The server writes only if the file still has the contents the diff showed when the edit
 * started. Otherwise `notice` asks the reader to overwrite the file on disk or discard their text.
 * Mod+Z reverts the last saved edit, outside text fields. `onSaved` reloads the diff.
 */
export function useFileEdits(
  workingCopy: string,
  onSaved: () => void,
): { save(path: string, original: string, contents: string): void; notice: ReactNode } {
  const activityKey = activityKeys.fileEdits(workingCopy);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [saved, setSaved] = useState<SavedEdit[]>([]);
  const reload = useRef(onSaved);
  reload.current = onSaved;
  // The shortcut's listener outlives the render that registered it.
  const undo = useRef(undoLast);
  undo.current = undoLast;

  useEffect(() => {
    if (!saved.length) return;
    return registerShortcuts(undoShortcuts, (event) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.shiftKey) return;
      if (!matchesShortcut(event, undoShortcuts)) return;
      event.preventDefault();
      undo.current();
    });
  }, [saved.length > 0]);

  /**
   * Write the reader's text in the background, and reload the diff once it is on disk.
   *
   * Activity's Retry sends the same write again. `overwrite` is a conflict the reader resolved in
   * favor of their text: the write then replaces the version on disk that the conflict showed.
   */
  function save(path: string, original: string, contents: string, overwrite?: Conflict) {
    const id = overwrite?.id ?? `${activityKey}:${crypto.randomUUID()}`;
    backgroundWrite({
      id,
      activityKey,
      label: `Save ${path}`,
      send,
      failed: () => reload.current(),
    });

    /** Read the file first: its hash names the version this write may replace. */
    async function send() {
      const disk =
        overwrite?.current ?? (await trpc.workingCopies.file.query({ id: workingCopy, path }));
      if (!overwrite && unixLines(disk.contents) !== unixLines(original)) conflict(disk);

      // The editor's text has LF line endings; a CRLF file keeps its own.
      const crlf = disk.contents.includes("\r\n");
      const text = crlf ? unixLines(contents).replace(/\n/g, "\r\n") : contents;
      const result = await trpc.workingCopies.writeFile.mutate({
        id: workingCopy,
        path,
        contents: text,
        hash: disk.hash,
      });
      if (!result.saved) conflict(result.current);

      setConflicts((entries) => entries.filter((entry) => entry.id !== id));
      setSaved((entries) => [...entries, { path, before: disk.contents, hash: result.hash }]);
      reload.current();
    }

    /** Keep the reader's text for the notice, and fail the write so Activity shows it unsaved. */
    function conflict(current: WorkingFile): never {
      setConflicts((entries) => [
        ...entries.filter((entry) => entry.id !== id),
        { id, path, contents, current },
      ]);
      throw new Error(`${path} changed on disk while you were editing it.`);
    }
  }

  /** Put back the contents from before the last saved edit, unless the file changed since. */
  function undoLast() {
    const edit = saved.at(-1);
    if (!edit) return;
    setSaved((entries) => entries.filter((entry) => entry !== edit));
    backgroundWrite({ activityKey, label: `Undo edit ${edit.path}`, send });

    /** Retry sends this again, and reports the same error while the file still differs. */
    async function send() {
      const result = await trpc.workingCopies.writeFile.mutate({
        id: workingCopy,
        path: edit!.path,
        contents: edit!.before,
        hash: edit!.hash,
      });
      if (!result.saved)
        throw new Error(`${edit!.path} changed after this edit, so the edit was not reverted.`);
      reload.current();
    }
  }

  /** Drop the reader's text and its failed write, and show the file as it is on disk. */
  function discard(conflict: Conflict) {
    activities.remove(conflict.id);
    setConflicts((entries) => entries.filter((entry) => entry !== conflict));
    reload.current();
  }

  const notice = conflicts.map((conflict) => (
    <div key={conflict.id} className="file-edit-notice" role="alert">
      <span>
        <code>{conflict.path}</code> changed on disk while you were editing it. Your edit is not
        saved.
      </span>
      <button
        type="button"
        onClick={() => save(conflict.path, conflict.current.contents, conflict.contents, conflict)}
      >
        Overwrite it with your edit
      </button>
      <button type="button" onClick={() => discard(conflict)}>
        Discard your edit
      </button>
    </div>
  ));

  return { save, notice };
}

/** A file's text with LF line endings, as the editor shows it. */
function unixLines(text: string): string {
  return text.replace(/\r\n/g, "\n");
}
