/** The message of a caught value: an Error's `message`, or the value as text when something else was thrown. */
export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
