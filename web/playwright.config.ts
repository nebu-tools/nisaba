import { defineConfig, devices } from "@playwright/test"

/** Set per browser: a device brings its own, smaller one, where the paper's toolbar folds into a menu. */
const viewport = { width: 1440, height: 900 }

/**
 * Browser tests against the real server binary. Each test starts its own
 * server on a free port with an empty data directory (e2e/harness.ts).
 *
 *   bun run e2e                       every test in Chromium and Firefox
 *   NISABA_BIN=path/to/nisaba         the binary; debug or release build
 *   SHOTS=1 bun run e2e a11y         writes the screenshots to /tmp/nisaba-e2e-shots
 */
export default defineConfig({
  testDir: "e2e",
  // The machine is shared: two servers and browsers at a time are enough.
  workers: Number(process.env.E2E_WORKERS ?? 2),
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: { actionTimeout: 10000, trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport } },
    { name: "firefox", use: { ...devices["Desktop Firefox"], viewport } },
  ],
})
