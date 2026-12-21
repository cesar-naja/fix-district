import path from "node:path";
import { defineConfig } from "@playwright/test";
import baseConfig from "../playwright.config";

/**
 * Config for the setup side of the two-runner Playwright MCP fixture. It reuses
 * the regular config unchanged (emulator and app web servers, global setup,
 * safety checks), points discovery at tunnel-setup/, and uses the quiet "line"
 * reporter: no HTML report, no retries (a retry would mint a second pair of
 * users).
 */
export default defineConfig({
  ...baseConfig,
  testDir: path.join(__dirname, "tunnel-setup"),
  testMatch: "setup*.spec.ts",
  reporter: [["line"]],
  retries: 0,
  fullyParallel: false,
});
