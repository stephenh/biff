import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

/**
 * Build the browser app once for every worker's server, before any worker starts.
 *
 * It builds into `node_modules/.cache`, not `dist/`, so a test run never replaces a build someone
 * is serving. Workers inherit `BIFF_TEST_DIST`, and each server reads the app from there.
 */
export default function globalSetup(): void {
  const root = resolve(import.meta.dirname, "../../..");
  const dist = resolve(root, "node_modules/.cache/biff-browser-dist");
  const build = spawnSync(
    "bun",
    [
      "node_modules/vite/bin/vite.js",
      "build",
      "--outDir",
      dist,
      "--emptyOutDir",
      "--logLevel",
      "error",
    ],
    { cwd: root, stdio: "inherit" },
  );
  if (build.status !== 0) throw new Error("Building the browser app for the specs failed");
  process.env.BIFF_TEST_DIST = dist;
}
