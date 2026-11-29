import { defineConfig, devices } from "@playwright/test"

/**
 * Browser tests against the real server binary. Each test starts its own
 * server on a free port with an empty data directory (e2e/harness.ts).
 *
 *   bun run e2e                       every test, Chromium and Firefox
 *   NISABA_BIN=path/to/nisaba         the binary; default ../target/release/nisaba
 *   SHOTS=1 bun run e2e shots         writes the screenshots to /tmp/nisaba-web-shots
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
  use: { trace: "retain-on-failure", viewport: { width: 1280, height: 800 } },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
    {
      name: "firefox",
      use: { ...devices["Desktop Firefox"], viewport: { width: 1280, height: 800 } },
      // The speed measures use Chromium's long-task entries and memory counters; the screenshots are taken once.
      testIgnore: [/speed\.spec\.ts/, /shots\.spec\.ts/],
    },
  ],
})
