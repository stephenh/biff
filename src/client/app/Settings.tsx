import { createContext, useEffect, useState } from "react";
import { DiffPerformance } from "../viewer/DiffPerformance";
import { ModalHeader } from "../ui/ModalHeader";
import { readingDefaults } from "../../shared/preferences";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "@fontsource/monaspace-argon/latin-400.css";
import "@fontsource/monaspace-argon/latin-500.css";

const codeFonts = [
  { label: "IBM Plex Mono", family: "IBM Plex Mono" },
  { label: "JetBrains Mono", family: "JetBrains Mono" },
  { label: "Monaspace Argon", family: "Monaspace Argon" },
  { label: "Geist Mono", family: "Geist Mono Variable" },
];

const textSizeRange = { min: 10, max: 34 };
interface ReadingSettings {
  font: string;
  size: number;
  collapseDeleted: boolean;
}
type SettingsState = ReturnType<typeof useReadingSettings>;
export const CollapseDeletedContext = createContext(readingDefaults.collapseDeleted);
export const ReadingTypographyContext = createContext({
  font: readingDefaults.font,
  size: readingDefaults.size,
});

/** Remember reading preferences across reviews and browser restarts. */
export function useReadingSettings() {
  const [settings, setSettings] = useState(readSettings);

  useEffect(() => {
    try {
      localStorage.setItem("biff:code-font", settings.font);
      localStorage.setItem("biff:code-size", String(settings.size));
      localStorage.setItem("biff:collapse-deleted", String(settings.collapseDeleted));
    } catch {
      /* Settings still apply when browser storage is unavailable. */
    }
  }, [settings]);

  return { settings, setSettings };
}

/** Keep reading preferences in a dismissible top-navigation popover. */
export function Settings(props: SettingsState & { trigger?: boolean }) {
  return (
    <>
      {props.trigger !== false && (
        <button className="settings-trigger" popoverTarget="reading-settings">
          Settings
        </button>
      )}
      <section
        id="reading-settings"
        className="settings-popover"
        popover="auto"
        role="dialog"
        aria-labelledby="settings-title"
        onToggle={(event) => {
          if (event.newState === "open")
            event.currentTarget.querySelector<HTMLSelectElement>("select")?.focus();
        }}
      >
        <ModalHeader
          title="Settings"
          titleId="settings-title"
          closeLabel="Close settings"
          popoverTarget="reading-settings"
        />
        <label>
          Code font
          <select
            aria-label="Code font"
            value={props.settings.font}
            onChange={(event) =>
              props.setSettings((current) => ({ ...current, font: event.target.value }))
            }
          >
            {codeFonts.map((font) => (
              <option key={font.family} value={font.family}>
                {font.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Text size <output>{props.settings.size}px</output>
          <input
            aria-label="Text size"
            type="range"
            min={textSizeRange.min}
            max={textSizeRange.max}
            value={props.settings.size}
            onChange={(event) =>
              props.setSettings((current) => ({ ...current, size: Number(event.target.value) }))
            }
          />
        </label>
        <label className="settings-checkbox">
          <input
            type="checkbox"
            checked={props.settings.collapseDeleted}
            onChange={(event) =>
              props.setSettings((current) => ({
                ...current,
                collapseDeleted: event.target.checked,
              }))
            }
          />
          Collapse deleted lines
        </label>
        <DiffPerformance />
      </section>
    </>
  );
}

/**
 * The saved font, text size and deleted-lines setting.
 *
 * A missing or invalid value falls back to its default, such as a font Biff no longer offers.
 */
function readSettings(): ReadingSettings {
  let { font, size, collapseDeleted } = readingDefaults;
  try {
    const savedFont = localStorage.getItem("biff:code-font");
    const savedSize = Number(localStorage.getItem("biff:code-size"));
    if (savedFont && codeFonts.some((font) => font.family === savedFont)) font = savedFont;
    if (
      Number.isInteger(savedSize) &&
      savedSize >= textSizeRange.min &&
      savedSize <= textSizeRange.max
    )
      size = savedSize;
    const savedCollapseDeleted = localStorage.getItem("biff:collapse-deleted");
    if (savedCollapseDeleted !== null) collapseDeleted = savedCollapseDeleted !== "false";
  } catch {
    /* Use defaults when browser storage is unavailable. */
  }
  return { font, size, collapseDeleted };
}
