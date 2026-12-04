import { defineConfig } from "@playwright/test";

export default defineConfig({
  // The UI in Chromium against the typed fake API (test/browser/fixtures/fakeApi.ts). See test/README.md.
  testDir: "./test/browser",
  // Keep failure output for the CI artifact; locally it is overwritten by the next run.
  reporter: process.env.CI ? [["line"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: "http://127.0.0.1:5173",
    viewport: { width: 1440, height: 900 },
    launchOptions: { executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" },
  },
  // Specs mock every API call, so only Vite runs. It proxies /api to a closed port: an unmocked request
  // fails visibly instead of reaching a live Biff daemon or GitHub.
  webServer: {
    // --force: dependency patches change without a lockfile edit, so never test a stale prebundle.
    command: "bun node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5173 --strictPort --force",
    env: { BIFF_PORT: "9" },
    url: "http://127.0.0.1:5173",
    reuseExistingServer: !process.env.CI,
  },
});
