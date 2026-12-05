import { defineConfig } from "@playwright/test";

/**
 * Specs that run against the real Biff server (`test/browser/support/server.ts`).
 *
 * The rest still answer the API with the fake in test/browser/fixtures/fakeApi.ts; each feature
 * folder moves here as it is converted. See test/README.md.
 */
const serverSpecs = [
  "**/progress/*.spec.ts",
  "**/pullRequests/*.spec.ts",
  "**/inbox/*.spec.ts",
  "**/resources/activity.spec.ts",
  "**/discussions/*.spec.ts",
  "**/navigation/*.spec.ts",
  "**/search/*.spec.ts",
  "**/viewer/context-expansion.spec.ts",
  "**/viewer/diff-viewer.spec.ts",
  "**/viewer/frozen-diff.spec.ts",
  "**/viewer/syntax-highlighting.spec.ts",
  "**/viewer/text-selection.spec.ts",
  "**/viewer/virtualization.spec.ts",
];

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
    { name: "server", testMatch: serverSpecs },
    // Vite serves the UI and proxies /api to a closed port: an unmocked request fails visibly
    // instead of reaching a live Biff daemon or GitHub.
    { name: "fake", testIgnore: serverSpecs, use: { baseURL: "http://127.0.0.1:5173" } },
  ],
  webServer: {
    // --force: dependency patches change without a lockfile edit, so never test a stale prebundle.
    command: "bun node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5173 --strictPort --force",
    env: { BIFF_PORT: "9" },
    url: "http://127.0.0.1:5173",
    reuseExistingServer: !process.env.CI,
  },
});
