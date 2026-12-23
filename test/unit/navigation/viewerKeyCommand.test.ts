import { describe, expect, it } from "bun:test";
import {
  viewerKeyCommand,
  viewerShortcutList,
  type KeyPress,
  type ViewerKeyContext,
} from "../../../src/client/navigation/viewerKeyCommand";

describe("viewerKeyCommand", () => {
  it("moves to the next line with j", () => {
    // Given a reader in a prepared file
    const context = reading();

    // When they press j
    const command = viewerKeyCommand(press("j"), context);

    // Then the cursor moves down a line
    expect(command).toEqual("nextLine");
  });

  it("ignores keys while file comments is open", () => {
    // Given file comments owns the keyboard
    const context = { ...reading(), pickerOpen: true };

    // When the reader presses j
    const command = viewerKeyCommand(press("j"), context);

    // Then the viewer does nothing
    expect(command).toEqual(undefined);
  });

  it("opens the file picker with Mod+P even over review search", () => {
    // Given review search is open
    const context = { ...reading(), searchOpen: true };

    // When the reader presses Ctrl+P
    const command = viewerKeyCommand({ ...press("p"), ctrlKey: true }, context);

    // Then the file picker opens
    expect(command).toEqual("pickFile");
  });

  it("does not open the file picker over a comment composer", () => {
    // Given a comment composer is open
    const context = { ...reading(), overlays: { ...noOverlays(), comment: true } };

    // When the reader presses Ctrl+P
    const command = viewerKeyCommand({ ...press("p"), ctrlKey: true }, context);

    // Then the viewer leaves the key to the composer
    expect(command).toEqual(undefined);
  });

  it("only closes follow-ups while their panel is open", () => {
    // Given the follow-up list is open
    const context = { ...reading(), followUpsOpen: true };

    // When the reader presses j
    const command = viewerKeyCommand(press("j"), context);

    // Then the viewer does nothing until the panel closes
    expect(command).toEqual(undefined);
  });

  it("allows only file navigation before the file is prepared", () => {
    // Given the open file is still preparing
    const context = { ...reading(), filePrepared: false };

    // When the reader presses l
    const command = viewerKeyCommand(press("l"), context);

    // Then they can still move to the next file
    expect(command).toEqual("nextFile");
  });

  it("ignores j before the file is prepared", () => {
    // Given the open file is still preparing
    const context = { ...reading(), filePrepared: false };

    // When the reader presses j
    const command = viewerKeyCommand(press("j"), context);

    // Then the stale cursor does not move
    expect(command).toEqual(undefined);
  });

  it("leaves Space to a focused button", () => {
    // Given focus is on a toolbar button in a review
    const context = { ...reading(), fromButton: true };

    // When the reader presses Space
    const command = viewerKeyCommand(press(" "), context);

    // Then the button gets the press
    expect(command).toEqual(undefined);
  });

  it("marks matching hunks with Shift+Space", () => {
    // Given a reader in a review
    const context = reading();

    // When they press Shift+Space
    const command = viewerKeyCommand({ ...press(" "), shiftKey: true }, context);

    // Then matching hunks are completed
    expect(command).toEqual("completeMatching");
  });

  it("peeks at deleted lines while Shift+D is held", () => {
    // Given a reader in a prepared file
    const context = reading();

    // When they press Shift+D
    const command = viewerKeyCommand({ ...press("D"), shiftKey: true }, context);

    // Then deletions show only while held
    expect(command).toEqual("peekDeletions");
  });

  it("explains that a partial imported patch cannot expand unmodified lines", () => {
    // Given an imported patch without its omitted context
    const context = { ...reading(), canExpandUnmodified: false };

    // When the reader presses u
    const command = viewerKeyCommand(press("u"), context);

    // Then the viewer reports why it cannot expand
    expect(command).toEqual("unmodifiedUnavailable");
  });

  it("closes file search before a reference pane on Escape", () => {
    // Given file search and a frozen reference pane are both open
    const context = { ...reading(), closable: true, fileSearchOpen: true, referenceOpen: true };

    // When the reader presses Escape
    const command = viewerKeyCommand(press("Escape"), context);

    // Then file search closes first
    expect(command).toEqual("closeFileSearch");
  });

  it("ignores keys that are not shortcuts here, such as typing in a field", () => {
    // Given matchesShortcut rejected the press
    const context = { ...reading(), matched: false };

    // When the reader presses j
    const command = viewerKeyCommand(press("j"), context);

    // Then the viewer does nothing
    expect(command).toEqual(undefined);
  });

  it("lists comment shortcuts only when the review has comments", () => {
    // Given a plain diff without comments
    const features = { ...reading(), comments: false };

    // When its shortcuts are listed
    const keys = viewerShortcutList(features).map((shortcut) => shortcut.keys);

    // Then the shortcut list omits c, C, and the r rephrase shortcuts
    expect(keys.filter((key) => ["c", "C", "r", "r s", "r c", "r l"].includes(key))).toEqual([]);
  });

  it("starts rephrasing with r when comments are available", () => {
    // Given a reader in a review with comments enabled
    const context = reading();

    // When they press r
    const command = viewerKeyCommand(press("r"), context);

    // Then the viewer runs the rephrase command
    expect(command).toEqual("rephrase");
  });

  it("rephrases the sentence with s while the r sequence is pending", () => {
    // Given the reader just pressed r without a selection
    const context = { ...reading(), rephrasePending: true };

    // When they press s
    const command = viewerKeyCommand(press("s"), context);

    // Then the viewer rephrases the sentence on the focused line
    expect(command).toEqual("rephraseSentence");
  });

  it("rephrases the comment with c while the r sequence is pending", () => {
    // Given the reader just pressed r without a selection
    const context = { ...reading(), rephrasePending: true };

    // When they press c
    const command = viewerKeyCommand(press("c"), context);

    // Then the viewer rephrases the comment instead of opening line comments
    expect(command).toEqual("rephraseComment");
  });

  it("rephrases the line with l while the r sequence is pending", () => {
    // Given the reader just pressed r without a selection
    const context = { ...reading(), rephrasePending: true };

    // When they press l
    const command = viewerKeyCommand(press("l"), context);

    // Then the viewer rephrases the line instead of opening the next file
    expect(command).toEqual("rephraseLine");
  });

  it("ignores r when comments are unavailable", () => {
    // Given a diff without comments
    const context = { ...reading(), comments: false };

    // When the reader presses r
    const command = viewerKeyCommand(press("r"), context);

    // Then the viewer does nothing
    expect(command).toEqual(undefined);
  });

  it("starts editing the file with e in a live working copy", () => {
    // Given a diff of files on disk
    const context = reading();

    // When the reader presses e
    const command = viewerKeyCommand(press("e"), context);

    // Then the file becomes editable
    expect(command).toEqual("editFile");
  });

  it("ignores e where the diff's files cannot be edited", () => {
    // Given a PR's diff, which shows no files on disk
    const context = { ...reading(), edit: false };

    // When the reader presses e
    const command = viewerKeyCommand(press("e"), context);

    // Then the viewer does nothing
    expect(command).toEqual(undefined);
  });

  it("ignores review keys while the reader edits the file", () => {
    // Given an open edit session whose editor has not taken focus yet
    const context = { ...reading(), editing: true };

    // When the reader types j
    const command = viewerKeyCommand(press("j"), context);

    // Then the cursor stays where it is
    expect(command).toEqual(undefined);
  });

  it("lists the edit shortcut only where files can be edited", () => {
    // Given a PR's diff, which shows no files on disk
    const features = { ...reading(), edit: false };

    // When its shortcuts are listed
    const keys = viewerShortcutList(features).map((shortcut) => shortcut.keys);

    // Then e is not offered
    expect(keys.filter((key) => key === "e")).toEqual([]);
  });
});

function press(key: string): KeyPress {
  return {
    key,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    defaultPrevented: false,
  };
}

function noOverlays(): ViewerKeyContext["overlays"] {
  return { comment: false, popover: false, dialog: false, ariaDialog: false };
}

/** A review with every feature, read with nothing else open. */
function reading(): ViewerKeyContext {
  return {
    review: true,
    symbols: true,
    tests: true,
    comments: true,
    historicalHunks: true,
    closable: false,
    edit: true,
    editing: false,
    pickerOpen: false,
    searchOpen: false,
    followUpsOpen: false,
    fileSearchOpen: false,
    referenceOpen: false,
    overlays: noOverlays(),
    filePrepared: true,
    matched: true,
    fromButton: false,
    canExpandUnmodified: true,
  };
}
