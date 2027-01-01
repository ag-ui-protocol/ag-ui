import { rejectMacBrowser } from "../../../../scripts/local-browser/policy.mjs";
rejectMacBrowser();

import { defineConfig, devices } from "@playwright/test";

// Runs the protocol-check scenarios against their own local server; no Dojo,
// no aimock. protocol-check.test.ts starts this config and judges the results.
export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 30_000,
  retries: 0,
  workers: 1,
  use: {
    headless: true,
    ...(process.env.AGUI_LOCAL_BROWSER_CONTAINER === "1"
      ? { launchOptions: { chromiumSandbox: true } }
      : {}),
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
