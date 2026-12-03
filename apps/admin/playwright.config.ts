import { defineConfig } from "@playwright/test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.FOLINEL_ADMIN_E2E_DIRECTORY ??= mkdtempSync(
  join(tmpdir(), "folinel-admin-browser-")
)
export default defineConfig({
  testDir: "./tests",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: "list",
  outputDir: "test-results",
  use: {
    baseURL: "http://127.0.0.1:5175",
    headless: true,
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    },
    viewport: { width: 1440, height: 1000 },
    trace: "off",
    screenshot: "off",
    video: "off",
  },
  webServer: [
    {
      command: "bun ../api/tests/fixtures/admin-browser-server.ts",
      url: "http://127.0.0.1:8891/health",
      timeout: 120_000,
      reuseExistingServer: false,
      gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
    },
    {
      command: "bun run dev --port 5175",
      url: "http://127.0.0.1:5175",
      env: { ADMIN_API_TARGET: "http://127.0.0.1:8891" },
      timeout: 30_000,
      reuseExistingServer: false,
    },
  ],
  globalTeardown: "./tests/cleanup.ts",
})
