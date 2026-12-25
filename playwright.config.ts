import { defineConfig, devices } from "@playwright/test";

const port = 9182;

export default defineConfig({
  testDir: "e2e",
  timeout: 45_000,
  workers: 1,
  forbidOnly: !!process.env.CI,
  use: { ...devices["Desktop Chrome"], baseURL: `http://127.0.0.1:${port}` },
  webServer: {
    // A new folder each time, so that no test depends on an earlier run.
    command: `server/target/release/tandem-server --listen 127.0.0.1:${port} --data "$(mktemp -d)" --web dist`,
    url: `http://127.0.0.1:${port}/health`,
  },
});
