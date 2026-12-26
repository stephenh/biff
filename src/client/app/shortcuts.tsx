import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";

export interface Shortcut {
  keys: string;
  description: string;
  aliases?: string[];
  /**
   * `ShortcutMenu` leaves this shortcut out.
   *
   * Some shortcuts need a held key or a click on the code, which the menu can't do. `d` and Space
   * have buttons beside the menu that suit touch better. I.e. Approve first scrolls to a hunk that is
   * off screen, but Space approves it unseen.
   */
  omitFromMenu?: boolean;
}
const registrations = new Map<symbol, Shortcut[]>();
const listeners = new Set<() => void>();
let snapshot: Shortcut[] = [];

/** Register page hints and their listener together so unmounting removes both. */
export function registerShortcuts(
  shortcuts: Shortcut[],
  handler: (event: KeyboardEvent) => void,
  capture = false,
) {
  const id = Symbol();
  registrations.set(id, shortcuts);
  publish();
  window.addEventListener("keydown", handler, capture);
  return () => {
    window.removeEventListener("keydown", handler, capture);
    registrations.delete(id);
    publish();
  };
}

/**
 * Match keys and aliases only where their focus policy leaves native editing intact.
 *
 * When a sequence prefix such as `"r"` is pending, the next key also matches any
 * registered two-key sequence starting with that prefix.
 */
export function matchesShortcut(
  event: KeyboardEvent,
  shortcuts: Shortcut[],
  prefix?: string,
): boolean {
  const key = `${event.ctrlKey || event.metaKey ? "Mod+" : ""}${event.altKey ? "Alt+" : ""}${event.shiftKey && event.key === " " ? "Shift+Space" : event.key}`;
  if (isTyping(event)) return false;
  // Checkbox activation and native range/radio navigation must not become review actions.
  if (
    event
      .composedPath()
      .some(
        (target) =>
          target instanceof HTMLInputElement &&
          (event.key === " " ||
            (event.key.startsWith("Arrow") && ["range", "radio"].includes(target.type))),
      )
  )
    return false;
  const candidates = prefix ? [`${prefix} ${key}`, key] : [key];
  return shortcuts.some((shortcut) =>
    [shortcut.keys, ...(shortcut.aliases ?? [])].some((listed) => candidates.includes(listed)),
  );
}

/**
 * Whether a key event comes from a text field, an editor or a select, including inside shadow
 * roots, so shortcuts leave it alone.
 */
export function isTyping(event: KeyboardEvent): boolean {
  return event
    .composedPath()
    .some(
      (target) =>
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.hasAttribute("data-editor-loading") ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement ||
          (target instanceof HTMLInputElement &&
            ![
              "button",
              "checkbox",
              "color",
              "file",
              "hidden",
              "image",
              "radio",
              "range",
              "reset",
              "submit",
            ].includes(target.type)) ||
          Boolean(target.closest('[role="textbox"], [role="searchbox"], [role="combobox"]'))),
    );
}

/** Show mounted page registrations rather than a second hard-coded help list. */
export function PageShortcuts() {
  const shortcuts = useSyncExternalStore(subscribe, getSnapshot);
  return (
    <div className="page-shortcuts">
      <ShortcutHelp shortcuts={shortcuts} page />
    </div>
  );
}

/**
 * The `?` button that shows a page's or dialog's shortcuts.
 *
 * `ShortcutHelp` handles only `?` and Escape. The page or dialog handles the listed keys.
 */
export function ShortcutHelp(props: { shortcuts: Shortcut[]; page?: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const scope = container.current?.closest<HTMLElement>(
      'dialog, [role="dialog"], [data-modal-scope]',
    );
    /** Dismiss help before Escape reaches its surrounding dialog or panel. */
    function keydown(event: KeyboardEvent) {
      const dismiss = event.key === "Escape" && open;
      if (
        (!dismiss && event.key !== "?") ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
      )
        return;
      // Question marks in text fields belong to the draft, not the navigation.
      if (!dismiss && isTyping(event)) return;
      const overlays = Array.from(
        document.querySelectorAll<HTMLElement>(
          'dialog[open], [role="dialog"]:not([popover]), [popover]:popover-open',
        ),
      );
      const focusedScope =
        event.target instanceof Element
          ? event.target.closest('dialog, [role="dialog"], [data-modal-scope]')
          : null;
      // A header's activity popover can live inside a native modal. Its help owns
      // question marks while focused, rather than toggling the underlying dialog.
      const modal = document.querySelector("dialog:modal");
      const popover = overlays
        .filter(
          (element) =>
            element.matches("[popover]:popover-open") && (!modal || modal.contains(element)),
        )
        .at(-1);
      const active = popover ?? modal ?? focusedScope ?? overlays.at(-1);
      if (
        props.page ? Boolean(active) : !scope || scope !== active || !scope.getClientRects().length
      )
        return;
      event.preventDefault();
      if (dismiss) {
        event.stopImmediatePropagation();
        setOpen(false);
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && container.current?.contains(focused)) focused.blur();
      } else setOpen((value) => !value);
    }
    /** Popovers stay mounted between openings, unlike most dialogs. */
    function reset() {
      setOpen(false);
    }
    // Capture keeps native dismissal and React's panel handlers from closing both layers.
    window.addEventListener("keydown", keydown, true);
    scope?.addEventListener("beforetoggle", reset);
    return () => {
      window.removeEventListener("keydown", keydown, true);
      scope?.removeEventListener("beforetoggle", reset);
    };
  }, [props.page, open]);

  return (
    <div className="shortcut-help" ref={container}>
      <button
        type="button"
        className="shortcuts-toggle"
        aria-label="Keyboard shortcuts"
        aria-expanded={open}
        aria-controls={id}
        title="Toggle keyboard shortcuts (?)"
        onClick={() => setOpen((value) => !value)}
      >
        ?
      </button>
      <ul
        id={id}
        hidden={!open}
        className="shortcut-list"
        style={{ "--rows-per-column": Math.ceil(props.shortcuts.length / 2) } as CSSProperties}
        aria-label="Available keyboard shortcuts"
        tabIndex={0}
      >
        {props.shortcuts.map((shortcut) => (
          <li key={shortcut.keys}>
            <kbd>{displayKey(shortcut.keys)}</kbd>
            <span>
              {shortcut.description}
              {shortcut.aliases?.length
                ? ` (also ${shortcut.aliases.map(displayKey).join(", ")})`
                : ""}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The `…` button and its menu of the page's shortcuts, for readers without a keyboard.
 *
 * Choosing a shortcut does the same as typing it.
 */
export function ShortcutMenu() {
  const shortcuts = useSyncExternalStore(subscribe, getSnapshot);
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  return (
    <>
      <button
        type="button"
        className="touch-key shortcut-menu-toggle"
        popoverTarget={id}
        aria-label="All shortcuts"
      >
        …
      </button>
      <div id={id} ref={menu} className="shortcut-menu" popover="auto">
        {shortcuts
          .filter((shortcut) => !shortcut.omitFromMenu)
          .map((shortcut) => (
            <button
              type="button"
              key={shortcut.keys}
              onClick={() => {
                // Pages ignore shortcuts while a popover is open, so close the menu first.
                menu.current?.hidePopover();
                pressKeys(shortcut.keys);
              }}
            >
              <kbd>{displayKey(shortcut.keys)}</kbd>
              <span>{shortcut.description}</span>
            </button>
          ))}
      </div>
    </>
  );
}

/** Keep file search compact by showing descriptions on hover, focus, or touch. */
export function ShortcutStrip(props: { shortcuts: Shortcut[] }) {
  const id = useId();
  const [position, setPosition] = useState({ left: 12, top: 0 });
  /** Position the hint below its key with room on both sides of the viewport. */
  function positionHint(element: HTMLElement) {
    const bounds = element.getBoundingClientRect();
    setPosition({
      // Reserve the tooltip's maximum width and a 12px margin.
      left: Math.max(12, Math.min(bounds.left, window.innerWidth - 340 - 12)),
      top: bounds.bottom,
    });
  }
  return (
    <div className="shortcut-strip" aria-label="Available keyboard shortcuts">
      {props.shortcuts.map((shortcut, index) => (
        <span
          className="shortcut-hint"
          key={shortcut.keys}
          onMouseEnter={(event) => positionHint(event.currentTarget)}
          onFocus={(event) => positionHint(event.currentTarget)}
        >
          <button
            type="button"
            className="shortcut-key"
            aria-label={`${displayKey(shortcut.keys)} shortcut`}
            aria-describedby={`${id}-${index}`}
          >
            <kbd>{displayKey(shortcut.keys)}</kbd>
          </button>
          <span className="shortcut-tooltip" style={position} role="tooltip" id={`${id}-${index}`}>
            <kbd>{displayKey(shortcut.keys)}</kbd>
            <span>{shortcut.description}</span>
          </span>
        </span>
      ))}
    </div>
  );
}

export const closeShortcuts: Shortcut[] = [{ keys: "Escape", description: "Close" }];

/**
 * Send a shortcut's keys to the page, as if the reader typed them.
 *
 * I.e. `g w` presses `g` and then `w`, and `Mod+p` presses `p` with Ctrl held.
 */
function pressKeys(keys: string) {
  for (const listed of keys.split(" ")) {
    // A browser reports Shift+Space as the key " " with Shift held, so send it that way.
    const shiftSpace = listed === "Shift+Space";
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: shiftSpace ? " " : listed.replace("Mod+", ""),
        ctrlKey: listed.startsWith("Mod+"),
        shiftKey: shiftSpace,
        cancelable: true,
      }),
    );
  }
}

/** Notify hint consumers; page components do not subscribe to their own registrations. */
function publish() {
  snapshot = [...registrations.values()].flat();
  listeners.forEach((listener) => listener());
}
/** Subscribe to mounted page registrations. */
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
/** The registered shortcuts; the same object until a registration changes them. */
function getSnapshot() {
  return snapshot;
}
/** A key's label for a key cap, such as "Space" or "⌘K", keeping its case and modifier. */
function displayKey(key: string): string {
  // Use the browser's platform, not the server's: a Mac can connect to a Linux-hosted Biff.
  const modifier = /Mac|iPhone|iPad|iPod/i.test(navigator.platform) ? "⌘" : "⌃";
  return key === " "
    ? "Space"
    : key
        .replace("Escape", "Esc")
        .replace("ArrowDown", "↓")
        .replace("ArrowUp", "↑")
        .replace("ArrowLeft", "←")
        .replace("ArrowRight", "→")
        .replace("Mod+", modifier);
}
