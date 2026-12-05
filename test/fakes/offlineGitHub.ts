/**
 * A `gh` that answers nothing, for tests that never expect to reach GitHub.
 *
 * Tests must not run the real `gh`: it would read or publish to GitHub with the developer's credentials.
 */
export async function offlineGitHub(args: string[]): Promise<string> {
  throw new Error(`Unexpected GitHub call in a test: ${args.join(" ")}`);
}
