import { defineConfig } from "@playwright/test";

/**
 * Specs that mount one piece of the UI without the app or its API. Vite serves the module each one
 * mounts.
 *
 * Every other spec runs against a real Biff server (`test/browser/support/server.ts`). See
 * test/README.md.
 */
const componentSpecs = ["**/resources/resources.spec.ts", "**/folds/fold-renderer.spec.ts"];

export default defineConfig({
  testDir: "./test/browser",
  // Builds the app that each worker's real server serves.
  globalSetup: "./test/browser/support/globalSetup.ts",
  // Keep failure output for the CI artifact; locally it is overwritten by the next run.
  reporter: process.env.CI ? [["line"], ["html", { open: "never" }]] : "list",
  use: {
    viewport: { width: 1440, height: 900 },
    launchOptions: { executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" },
  },
  projects: [
    // Each worker starts its own server on a free port, so these need no fixed port.
    { name: "server", testIgnore: componentSpecs },
    // Vite serves the components. It proxies /api to a closed port, so a stray API request fails
    // visibly instead of reaching a live Biff daemon or GitHub.
    { name: "components", testMatch: componentSpecs, use: { baseURL: "http://127.0.0.1:5173" } },
  ],
  webServer: {
    // --force: dependency patches change without a lockfile edit, so never test a stale prebundle.
    command: "bun node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5173 --strictPort --force",
    env: { BIFF_PORT: "9" },
    url: "http://127.0.0.1:5173",
    reuseExistingServer: !process.env.CI,
  },
});
