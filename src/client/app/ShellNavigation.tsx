import { createContext, useContext, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation } from "wouter";
import { ActivityIndicator } from "../resources/ActivityIndicator";
import { ModalHeader } from "../ui/ModalHeader";
import { useTouchInput } from "../ui/reactHooks";
import { ReloadButton } from "../ui/ReloadButton";
import { Settings, type useReadingSettings } from "./Settings";
import { PageShortcuts } from "./shortcuts";

export const NavigationTarget = createContext<
  ((target: HTMLDivElement | null) => void) | undefined
>(undefined);

/**
 * The Biff logo on dashboards, linking to the working copies.
 *
 * Reviews show `BiffMenu` in its place, at the same size and position.
 */
export function BiffBrand(props: { tagline?: boolean }) {
  return (
    <Link className="brand" href="/workspaces">
      biff{props.tagline && <span>big diff. easy eyes.</span>}
    </Link>
  );
}

/**
 * The slot in a review's toolbar where `ShellNavigation` renders, so global links take no row of
 * their own.
 */
export function ReviewNavigation() {
  return <div className="review-navigation" ref={useContext(NavigationTarget)} />;
}

/**
 * The global links and settings, rendered into the review toolbar's slot when a review provides
 * one.
 */
export function ShellNavigation(props: {
  target: HTMLDivElement | null;
  reading: ReturnType<typeof useReadingSettings>;
}) {
  // On a touch screen, the reader may have opened Biff from the home screen, where only this button
  // reloads it (see `ReloadButton`). With a mouse, they normally have the browser's own button.
  // Render `PageShortcuts` on a touch screen too, because it handles `?` from an attached keyboard.
  // The CSS hides only its button (see `.page-shortcuts`).
  const touch = useTouchInput();
  if (props.target)
    return createPortal(
      <>
        <Settings {...props.reading} trigger={false} />
        {touch && <ReloadButton />}
        <PageShortcuts />
        <ActivityIndicator global />
      </>,
      props.target,
    );

  return (
    <header className="shell-header">
      <BiffBrand tagline />
      <nav className="shell-nav" aria-label="Main navigation">
        <NavigationLinks />
        <Settings {...props.reading} />
        {touch && <ReloadButton />}
        <PageShortcuts />
        <ActivityIndicator global />
      </nav>
    </header>
  );
}

/**
 * The Biff logo as a review's menu of global links and Settings.
 *
 * Reviews have no room for the dashboard's inline links, so the wordmark opens them instead.
 * Native popover dismissal and tab navigation keep this a small navigation panel, not an
 * application menu.
 */
export function BiffMenu() {
  const panel = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="brand biff-menu-trigger"
        popoverTarget="biff-menu"
        aria-label="Biff menu"
        aria-expanded={open}
        title="Menu: My PRs, Needs Review, Working Copies, Settings"
      >
        biff
      </button>
      <section
        id="biff-menu"
        ref={panel}
        className="biff-menu"
        popover="auto"
        role="dialog"
        aria-labelledby="biff-menu-title"
        onToggle={(event) => {
          setOpen(event.newState === "open");
          if (event.newState === "open")
            event.currentTarget.querySelector<HTMLAnchorElement>("nav a")?.focus();
        }}
      >
        <ModalHeader
          title="Biff"
          titleId="biff-menu-title"
          closeLabel="Close Biff menu"
          popoverTarget="biff-menu"
          activity={false}
        />
        <nav
          aria-label="Main navigation"
          onClick={(event) => {
            if (event.target instanceof Element && event.target.closest("a"))
              panel.current?.hidePopover();
          }}
        >
          <NavigationLinks />
          <button
            type="button"
            className="settings-trigger"
            onClick={() => {
              // A native invoker inside this panel would keep it open beneath Settings.
              panel.current?.hidePopover();
              trigger.current?.focus({ preventScroll: true });
              document.getElementById("reading-settings")?.showPopover();
            }}
          >
            Settings
          </button>
        </nav>
      </section>
    </>
  );
}

/** The global links, with the current page marked, for both the full and the compact navigation. */
function NavigationLinks() {
  const [location] = useLocation();
  return (
    <>
      <Link href="/prs" aria-current={location === "/prs" ? "page" : undefined}>
        My PRs
      </Link>
      <Link href="/needs-review" aria-current={location === "/needs-review" ? "page" : undefined}>
        Needs Review
      </Link>
      <Link
        href="/workspaces"
        aria-current={location.startsWith("/workspaces") ? "page" : undefined}
      >
        Working Copies
      </Link>
    </>
  );
}
