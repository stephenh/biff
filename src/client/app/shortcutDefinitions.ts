import type { Shortcut } from "./shortcuts";

export const inboxShortcuts: Shortcut[] = [
  { keys: "j", description: "Next PR" },
  { keys: "k", description: "Previous PR" },
  { keys: "s", aliases: ["S"], description: "Snooze / unsnooze focused PR" },
  { keys: "a", aliases: ["A"], description: "Archive / restore focused PR" },
];
export const authorShortcuts: Shortcut[] = [
  { keys: "h", description: "Previous author" },
  { keys: "l", description: "Next author" },
];
export const textSelectionShortcuts: Shortcut[] = [
  {
    keys: "Double-click → Shift-click",
    description: "Select word to word and copy source text",
    omitFromMenu: true,
  },
];
export const historyShortcuts: Shortcut[] = [
  { keys: "ArrowLeft", aliases: ["Alt+ArrowLeft"], description: "Back in history" },
  { keys: "ArrowRight", aliases: ["Alt+ArrowRight"], description: "Forward in history" },
];
export const viewerShortcuts: Shortcut[] = [
  { keys: "j", description: "Next line" },
  { keys: "k", description: "Previous line" },
  { keys: "y", description: "Yank current line to clipboard" },
  ...textSelectionShortcuts,
  { keys: "n", description: "Next unreviewed hunk" },
  { keys: "p", description: "Previous unreviewed hunk" },
  { keys: "h", description: "Previous file" },
  { keys: "l", description: "Next file" },
  { keys: "d", description: "Toggle nearby deleted lines", omitFromMenu: true },
  { keys: "D", description: "Hold to peek at deleted lines", omitFromMenu: true },
  { keys: "u", description: "Toggle unmodified lines" },
  { keys: "U", description: "Hold to peek at unmodified lines", omitFromMenu: true },
  { keys: "f", description: "Freeze current line in a reference pane" },
  { keys: "/", description: "Find in current file" },
  { keys: "Mod+p", description: "Go to file" },
  { keys: "Mod+f", description: "Find files and symbols" },
];
export const progressShortcuts: Shortcut[] = [
  { keys: " ", description: "Mark hunk reviewed and advance", omitFromMenu: true },
  { keys: "Shift+Space", description: "Mark identical hunks in this file reviewed and advance" },
  { keys: "!", description: "Toggle follow-up; mark reviewed and advance" },
  { keys: "N", description: "Next follow-up" },
  { keys: "P", description: "Previous follow-up" },
  { keys: "L", description: "Mark file reviewed and open next file" },
];
export const pickerShortcuts: Shortcut[] = [
  { keys: "ArrowDown", description: "Next result" },
  { keys: "ArrowUp", description: "Previous result" },
  { keys: "Enter", description: "Open selected result" },
  { keys: "Escape", description: "Close" },
];
export const commentShortcuts: Shortcut[] = [
  { keys: "j", aliases: ["ArrowDown"], description: "Next thread" },
  { keys: "k", aliases: ["ArrowUp"], description: "Previous thread" },
  { keys: "h", aliases: ["ArrowLeft"], description: "This file" },
  { keys: "l", aliases: ["ArrowRight"], description: "Entire review" },
  { keys: "Enter", description: "Open focused thread and reply" },
];
export const messageShortcuts: Shortcut[] = [
  { keys: "j", description: "Next comment" },
  { keys: "k", description: "Previous comment" },
  { keys: "Space", description: "Mark comment read and advance" },
];
