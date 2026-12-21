import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

/**
 * Trusted config for the credentialed Planner's Playwright MCP server.
 *
 * It never starts an app, an emulator or Clerk: the app under test runs in a
 * separate, credential-free job and is reached only through the run-scoped
 * endpoint (PLANNER_ENDPOINT_URL) with its run token. Everything here comes
 * from the reviewed workflow revision, not from the generated checkout.
 *
 * The token travels as a cookie scoped to the endpoint host, so it is never
 * sent to third-party origins (an extra HTTP header would be).
 */
const url = process.env.PLANNER_ENDPOINT_URL;
const token = process.env.PLANNER_ENDPOINT_TOKEN;
if (!url || !token) throw new Error('PLANNER_ENDPOINT_URL and PLANNER_ENDPOINT_TOKEN are required.');
const target = new URL(url);
/** Where the browser runner keeps per-role session state. It never leaves that runner. */
const sessionsDir = process.env.PLANNER_SESSIONS_DIR;

export default defineConfig({
  testDir: path.join(__dirname, 'remote-seeds'),
  testMatch: 'seed*.spec.ts',
  outputDir: path.join(os.tmpdir(), 'planner-remote-results'),
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: target.origin,
    storageState: {
      cookies: [{ name: 'planner_token', value: token, domain: target.hostname, path: '/', expires: -1, httpOnly: true, secure: target.protocol === 'https:', sameSite: 'Lax' }],
      origins: [],
    },
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  // `chromium` is the first project and so the default for planner_setup_page: signed out.
  // `customer` and `technician` exist only when the browser runner has established their
  // sessions (see .github/scripts/planner-sessions.mjs). Each project is its own browser context.
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    ...(sessionsDir ? ['customer', 'technician'].map(role => ({ name: role, use: { ...devices['Desktop Chrome'], storageState: path.join(sessionsDir, `${role}.json`) } })) : []),
  ],
});
