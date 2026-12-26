import type { Shortcut } from "../app/shortcuts";
import { progressShortcuts, viewerShortcuts } from "../app/shortcutDefinitions";

/** What a key press asks the diff viewer to do. */
export type ViewerKeyCommand =
  | "findSymbol"
  | "findTest"
  | "pickFile"
  | "searchReview"
  | "closeFollowUps"
  | "searchFile"
  | "closeFileSearch"
  | "closeReference"
  | "freezeLine"
  | "editFile"
  | "copyLine"
  | "flagFollowUp"
  | "nextFollowUp"
  | "previousFollowUp"
  | "completeHunk"
  | "completeMatching"
  | "openFileComments"
  | "openLineComments"
  | "rephrase"
  | "rephraseLine"
  | "rephraseSentence"
  | "rephraseComment"
  | "toggleDeletions"
  | "peekDeletions"
  | "unmodifiedUnavailable"
  | "toggleUnmodified"
  | "peekUnmodified"
  | "nextHunk"
  | "previousHunk"
  | "nextLine"
  | "previousLine"
  | "openHistorical"
  | "markFileReviewed"
  | "previousFile"
  | "nextFile";

/** The parts of a key press the viewer's shortcuts look at; a `KeyboardEvent` has them all. */
export interface KeyPress {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing: boolean;
  defaultPrevented: boolean;
}

/** Which viewer features are available, independent of focus and open overlays. */
export interface ViewerFeatures {
  review: boolean;
  symbols: boolean;
  tests: boolean;
  comments: boolean;
  /** The file has previously seen hunks that the H pane can show. */
  historicalHunks: boolean;
  /** File search or a reference pane is open, so Escape closes it. */
  closable: boolean;
  /** The diff shows a live working copy, whose files the reader can edit. */
  edit: boolean;
}

/** Where focus and overlays are when a key is pressed, as the viewer reads them from the page. */
export interface ViewerKeyContext extends ViewerFeatures {
  /** The file picker, symbol picker, file comments, or line thread picker owns the keyboard. */
  pickerOpen: boolean;
  searchOpen: boolean;
  followUpsOpen: boolean;
  /** The reader is editing the file in the diff, so keys are text for the editor. */
  editing: boolean;
  fileSearchOpen: boolean;
  referenceOpen: boolean;
  /** Overlays open anywhere on the page. */
  overlays: { comment: boolean; popover: boolean; dialog: boolean; ariaDialog: boolean };
  /** The open file has finished preparing, so its rows can take the cursor. */
  filePrepared: boolean;
  /** `matchesShortcut` accepts the press: it is a listed key and focus is not in a text field. */
  matched: boolean;
  /** The press started on a button, which Space should click instead. */
  fromButton: boolean;
  /** Omitted context can be loaded; a partial imported patch cannot show unmodified lines. */
  canExpandUnmodified: boolean;
  /** The reader pressed `r` without a text selection and may follow it with `s`, `c`, or `l`. */
  rephrasePending?: boolean;
}

/**
 * Decide which viewer command a key press means, or none.
 *
 * Mod+O, Mod+P, and Mod+F open search surfaces whenever no comment composer is open, even over
 * review search. Every other key waits until search, follow-ups, pickers, and dialogs close. It
 * also waits while the reader edits the file, so a key typed before the editor takes focus does
 * nothing. Until the open file is prepared, only file navigation works, so a stale cursor cannot
 * act. A command only applies when its feature is available, such as Space in a review.
 *
 * I.e. pressing D with Shift while reading means "peekDeletions"; pressing it while file comments
 * is open means nothing.
 */
export function viewerKeyCommand(
  press: KeyPress,
  context: ViewerKeyContext,
): ViewerKeyCommand | undefined {
  if (press.defaultPrevented || press.isComposing || context.pickerOpen) return undefined;
  const overlays = context.overlays;
  const mod = (press.ctrlKey || press.metaKey) && !press.altKey;
  const letter = press.key.toLowerCase();
  // A comment composer or a popover covers the diff.
  const covered = overlays.comment || overlays.popover;
  if (mod && letter === "o" && context.symbols && !covered && !overlays.dialog) return "findSymbol";
  if (mod && letter === "p" && !covered) return "pickFile";
  if (mod && letter === "f" && !overlays.comment) return "searchReview";
  if (context.searchOpen || context.editing) return undefined;
  if (context.followUpsOpen) return press.key === "Escape" ? "closeFollowUps" : undefined;
  if (covered || overlays.dialog || overlays.ariaDialog) return undefined;
  if (press.ctrlKey || press.metaKey || press.altKey) return undefined;
  if (!context.filePrepared && !["h", "l", "L"].includes(press.key)) return undefined;
  if (!context.matched) return undefined;

  const key = press.key;
  if (context.rephrasePending && context.comments) {
    if (key === "s") return "rephraseSentence";
    if (key === "c") return "rephraseComment";
    if (key === "l") return "rephraseLine";
  }
  if (key === "/") return "searchFile";
  if (key === "t" && context.tests) return "findTest";
  if (key === "Escape" && context.fileSearchOpen) return "closeFileSearch";
  if (key === "Escape" && context.referenceOpen) return "closeReference";
  if (key === "f") return "freezeLine";
  if (key === "e" && context.edit) return "editFile";
  if (key === "y") return "copyLine";
  if (key === "!" && context.review) return "flagFollowUp";
  if (key === "N" && context.review) return "nextFollowUp";
  if (key === "P" && context.review) return "previousFollowUp";
  if (key === " " && context.review) {
    if (context.fromButton) return undefined;
    return press.shiftKey ? "completeMatching" : "completeHunk";
  }
  if (key === "C" && context.comments) return "openFileComments";
  if (key === "c" && context.comments) return "openLineComments";
  if (key === "r" && context.comments) return "rephrase";
  if (key === "d" || key === "D") return press.shiftKey ? "peekDeletions" : "toggleDeletions";
  if (key === "u" || key === "U") {
    if (!context.canExpandUnmodified) return "unmodifiedUnavailable";
    return press.shiftKey ? "peekUnmodified" : "toggleUnmodified";
  }
  if (key === "n") return "nextHunk";
  if (key === "p") return "previousHunk";
  if (key === "j") return "nextLine";
  if (key === "k") return "previousLine";
  if (key === "H" && context.historicalHunks) return "openHistorical";
  if (key === "L" && context.review) return "markFileReviewed";
  if (key === "h") return "previousFile";
  if (key === "l") return "nextFile";
  return undefined;
}

/** List the viewer shortcuts for the page's help, with only the features this review has. */
export function viewerShortcutList(features: ViewerFeatures): Shortcut[] {
  return [
    ...viewerShortcuts,
    ...(features.review ? progressShortcuts : []),
    ...(features.tests ? [{ keys: "t", description: "Find test in current file" }] : []),
    ...(features.symbols
      ? [
          { keys: "Mod+o", description: "Find symbol" },
          { keys: "Mod+Click", description: "Go to declaration", omitFromMenu: true },
        ]
      : []),
    ...(features.historicalHunks
      ? [{ keys: "H", description: "Open historical hunks for this file" }]
      : []),
    ...(features.comments
      ? [
          { keys: "c", description: "Open comments on focused line" },
          { keys: "C", description: "Open file comments" },
          { keys: "r", description: "Rephrase selected text" },
          { keys: "r s", description: "Rephrase sentence on focused line" },
          { keys: "r c", description: "Rephrase comment on focused line" },
          { keys: "r l", description: "Rephrase focused line" },
        ]
      : []),
    ...(features.edit
      ? [
          {
            keys: "e",
            description:
              "Edit the file in the diff at the focused line; Mod+S saves, Escape discards",
          },
        ]
      : []),
    ...(features.closable
      ? [{ keys: "Escape", description: "Close file search or reference pane" }]
      : []),
  ];
}
