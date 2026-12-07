/**
 * Where a value is saved: the browser's localStorage, its sessionStorage, or a `Storage` a test
 * passes in.
 *
 * The names let the functions below look up the browser's storage inside their `try`. Reading
 * `window.localStorage` itself throws when the browser blocks storage.
 */
export type StorageArea = "local" | "session" | Storage;

/**
 * The JSON value saved at `key`, or undefined when there is none, it doesn't parse, `isValid`
 * rejects it, or the browser blocks storage.
 *
 * I.e. `readJson("biff:position:acme/app/12", isLine, "session")` is the saved line, or undefined.
 */
export function readJson<T>(
  key: string,
  isValid: (value: unknown) => value is T,
  area: StorageArea = "local",
): T | undefined {
  try {
    const value: unknown = JSON.parse(storageFor(area).getItem(key) ?? "null");
    return isValid(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Save `value` as JSON at `key`, or remove `key` when `value` is undefined.
 *
 * Returns false when the browser couldn't save, such as when storage is full or blocked.
 */
export function writeJson(key: string, value: unknown, area: StorageArea = "local"): boolean {
  try {
    const storage = storageFor(area);
    if (value === undefined) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** Whether a parsed value is a JSON object, so its fields can be checked one by one. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `Storage` an area names. Reading `localStorage` or `sessionStorage` can throw. */
function storageFor(area: StorageArea): Storage {
  if (area === "local") return localStorage;
  if (area === "session") return sessionStorage;
  return area;
}
