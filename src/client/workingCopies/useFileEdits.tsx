import { useEffect, useRef, useState, type ReactNode } from "react";
import type { WorkingFile } from "../../shared/workingCopies/workingCopies";
import { matchesShortcut, registerShortcuts, type Shortcut } from "../app/shortcuts";
import { activities, useActivityEntries } from "../resources/activity";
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

// Activity outlives the review that started a save. Keep the conflicting text for the same lifetime.
const conflicts = new Map<string, Conflict>();

/**
 * Save working-copy files the reader edited in the diff.
 *
 * The server writes only if the file still has the contents the diff showed when the edit
 * started. Otherwise `notice` asks the reader to overwrite the file on disk or discard their text.
 * Mod+Z reverts the last saved edit, outside text fields. `onSaved` reloads the diff.
 */
export function useFileEdits(
  workingCopy: string,
  onSaved?: () => void,
): {
  begin(path: string, original: string): Promise<(contents: string) => void>;
  notice: ReactNode;
} {
  const activityKey = activityKeys.fileEdits(workingCopy);
  const [saved, setSaved] = useState<SavedEdit[]>([]);
  const reload = useRef(onSaved);
  reload.current = onSaved;
  // The shortcut's listener outlives the render that registered it.
  const undo = useRef(undoLast);
  undo.current = undoLast;

  useEffect(() => {
    // The reader can undo a working-copy save even after an agent pins the review's final snapshot.
    if (!saved.length) return;
    return registerShortcuts(undoShortcuts, (event) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.shiftKey) return;
      if (!matchesShortcut(event, undoShortcuts)) return;
      event.preventDefault();
      undo.current();
    });
  }, [saved.length > 0]);

  /** Allow edits from a parent revision when the file matches the working copy. */
  async function begin(path: string, original: string) {
    const disk = await trpc.workingCopies.file.query({ id: workingCopy, path });
    if (unixLines(disk.contents) !== unixLines(original))
      throw new Error(
        "This revision differs from the working copy. Open @ to edit the current file.",
      );
    return (contents: string) => save(path, disk, contents);
  }

  /**
   * Write the reader's text in the background, and reload the diff once it is on disk.
   *
   * Retry reuses the same hash. Overwrite starts a new save with the hash from the conflict.
   */
  function save(
    path: string,
    disk: WorkingFile,
    contents: string,
    id = `${activityKey}:${crypto.randomUUID()}`,
  ) {
    backgroundWrite({
      id,
      activityKey,
      label: `Save ${path}`,
      send,
      failed: () => reload.current?.(),
    });

    /** Keep the original line endings on disk. */
    async function send() {
      const crlf = disk.contents.includes("\r\n");
      const text = crlf ? unixLines(contents).replace(/\n/g, "\r\n") : contents;
      const result = await trpc.workingCopies.writeFile.mutate({
        id: workingCopy,
        path,
        contents: text,
        hash: disk.hash,
      });
      if (!result.saved) {
        conflicts.set(id, { id, path, contents, current: result.current });
        throw new Error(`${path} changed on disk while you were editing it.`);
      }

      conflicts.delete(id);
      setSaved((entries) => [...entries, { path, before: disk.contents, hash: result.hash }]);
      reload.current?.();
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
      reload.current?.();
    }
  }

  /** Drop the reader's text and its failed write, and show the file as it is on disk. */
  function discard(conflict: Conflict) {
    conflicts.delete(conflict.id);
    activities.remove(conflict.id);
    reload.current?.();
  }

  return {
    begin,
    notice: (
      <FileEditNotice
        activityKey={activityKey}
        discard={discard}
        overwrite={(edit) => save(edit.path, edit.current, edit.contents, edit.id)}
      />
    ),
  };
}

/** Show one failed save at a time, even after the reader leaves this review and returns. */
function FileEditNotice(props: {
  activityKey: string;
  discard(edit: Conflict): void;
  overwrite(edit: Conflict): void;
}) {
  const conflict = useActivityEntries()
    .filter((entry) => entry.activityKey === props.activityKey && entry.status === "error")
    .map((entry) => conflicts.get(entry.id))
    .find((entry) => entry !== undefined);
  if (!conflict) return null;
  return (
    <div key={conflict.id} className="file-edit-notice" role="alert">
      <span>
        <code>{conflict.path}</code> changed on disk while you were editing it. Your edit is not
        saved.
      </span>
      <button type="button" onClick={() => props.overwrite(conflict)}>
        Overwrite it with your edit
      </button>
      <button type="button" onClick={() => props.discard(conflict)}>
        Discard your edit
      </button>
    </div>
  );
}

/** A file's text with LF line endings, as the editor shows it. */
function unixLines(text: string): string {
  return text.replace(/\r\n/g, "\n");
}
