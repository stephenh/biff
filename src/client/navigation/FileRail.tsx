import { useState, type CSSProperties, type ReactNode } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { FileEntry } from "./fileOrder";
import { FileChangeTag } from "../viewer/FileChangeTag";
import { UnreadThreadBadge } from "../discussions/UnreadThreadBadge";

interface Props {
  entries: FileEntry<Pick<FileDiffMetadata, "name" | "type">>[];
  index: number;
  /** Files whose reviewable hunks are all approved. */
  reviewedPaths?: ReadonlySet<string>;
  unreadThreads?: Record<string, number>;
  currentProgress?: ReactNode;
  currentReviewToggle?: ReactNode;
  onOpenComments(index: number): void;
  onSelect(index: number): void;
  /**
   * Open the list of files from the current file's name. Absent with a mouse, where a click on the
   * name copies its path.
   */
  onPickFile?(): void;
}

/** Center the current basename while adjacent files slide through the rail. */
export function FileRail(props: Props) {
  return (
    <div className="file-rail">
      <div className="file-rail-track" style={{ "--file-index": props.index } as CSSProperties}>
        {props.entries.map((entry, index) => (
          <div
            className={`file-tile${index === props.index ? " current-file" : ""}`}
            key={entry.file.name}
          >
            <div className="file-name-box">
              {index === props.index && props.currentReviewToggle}
              <FileChangeTag type={entry.file.type} />
              {index === props.index ? (
                props.onPickFile ? (
                  <button
                    type="button"
                    className="current-file-name"
                    aria-label={`Change file from ${entry.file.name}`}
                    onClick={props.onPickFile}
                  >
                    <CurrentFileLabel
                      path={entry.file.name}
                      viewed={Boolean(props.reviewedPaths?.has(entry.file.name))}
                    />
                  </button>
                ) : (
                  <CopyPath
                    path={entry.file.name}
                    viewed={Boolean(props.reviewedPaths?.has(entry.file.name))}
                  />
                )
              ) : (
                <button
                  className="file-neighbor"
                  title={entry.file.name}
                  aria-label={`Open ${entry.file.name}`}
                  tabIndex={Math.abs(index - props.index) === 1 ? 0 : -1}
                  onClick={() => props.onSelect(index)}
                >
                  <span
                    className={
                      props.reviewedPaths?.has(entry.file.name) ? "viewed-file" : undefined
                    }
                  >
                    {basename(entry.file.name)}
                  </span>
                </button>
              )}
              {index === props.index && props.currentProgress}
              {(props.unreadThreads?.[entry.file.name] ?? 0) > 0 && (
                <button
                  className="unread-thread-trigger"
                  aria-label={`${props.unreadThreads![entry.file.name]} unread threads in ${entry.file.name}`}
                  tabIndex={Math.abs(index - props.index) <= 1 ? 0 : -1}
                  onClick={() => props.onOpenComments(index)}
                >
                  <UnreadThreadBadge count={props.unreadThreads![entry.file.name]} />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Copy the repository-relative path without changing the selected file. */
function CopyPath(props: { path: string; viewed: boolean }) {
  const [status, setStatus] = useState("");

  async function copy() {
    try {
      await navigator.clipboard.writeText(props.path);
      setStatus("Copied!");
    } catch {
      setStatus("Could not copy path");
    }
  }

  return (
    <>
      <button
        type="button"
        className="current-file-name"
        aria-label={`Copy path ${props.path}`}
        title={status || "Click to copy relative path"}
        onClick={() => void copy()}
        onMouseLeave={() => setStatus("")}
        onBlur={() => setStatus("")}
      >
        <CurrentFileLabel {...props} />
      </button>
      <span className="copy-path-status" role="status">
        {status}
      </span>
    </>
  );
}

/** The open file's name, which copies its path or opens the list of files. */
function CurrentFileLabel(props: { path: string; viewed: boolean }) {
  return (
    <span
      className={props.viewed ? "viewed-file" : undefined}
      aria-label="Current file"
      title={props.path}
    >
      {basename(props.path)}
    </span>
  );
}

/** A path's file name, for the rail's labels; the full path shows in the tooltip. */
function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
