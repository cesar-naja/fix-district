import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { appEnv, createGateway, envLeaks, SHUTDOWN_PATH, TOKEN_HEADER, verifyEndpoint } from './planner-endpoint.mjs';

// Fixture app + fixture criteria + test-only auth. No Jira, Claude, Clerk or network.

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'f'.repeat(40);
const RUN = '42-1';
const TOKEN = 't'.repeat(48);

// Dummy markers standing in for the Planner's credentials.
const MARKERS = {
  ANTHROPIC_API_KEY: 'dummy-anthropic-marker-91c2',
  CLAUDE_CODE_OAUTH_TOKEN: 'dummy-claude-oauth-marker-77aa',
  JIRA_API_TOKEN: 'dummy-jira-marker-3e5d',
  JIRA_EMAIL: 'dummy-jira-email-marker@example.test',
  GITHUB_TOKEN: 'dummy-github-write-marker-b410',
  GH_TOKEN: 'dummy-gh-marker-55f0',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'dummy-oidc-marker-08c8',
};
const plannerEnv = { ...process.env, ...MARKERS };

const freePort = () => new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });

async function until(check, what) {
  for (let i = 0; i < 100; i++) { try { if (await check()) return; } catch { /* not yet */ } await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error(`Timed out waiting for ${what}.`);
}

// The isolated app side: the fixture app started with the allowlisted environment
// (even though this process holds the markers), behind the real gateway.
async function startStack({ sha = SHA, onShutdown } = {}) {
  const appPort = await freePort();
  const app = spawn(process.execPath, [path.join(here, 'fixtures/planner/fixture-app.mjs')], { env: appEnv(plannerEnv, { PORT: String(appPort) }), stdio: 'ignore' });
  await until(async () => (await fetch(`http://127.0.0.1:${appPort}/`)).ok, 'the fixture app');
  const gateway = createGateway({ upstreamPort: appPort, token: TOKEN, sha, runId: RUN, onShutdown });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${gateway.address().port}`;
  return { url, appPort, stop: () => { app.kill(); gateway.close(); gateway.closeAllConnections(); } };
}

const get = (url, pathname, headers = { [TOKEN_HEADER]: TOKEN }) => fetch(new URL(pathname, url), { headers, redirect: 'manual' });
const verify = (stack, overrides = {}) => verifyEndpoint({ url: stack.url, token: TOKEN, sha: SHA, runId: RUN, allowLoopback: true, ...overrides });

test('the app environment is an allowlist: dummy Planner credentials never reach the app', async () => {
  const detected = envLeaks(plannerEnv, Object.values(MARKERS));
  for (const name of Object.keys(MARKERS)) {
    assert.ok(detected.includes(name), `control: detect the dummy marker for ${name}`);
  }
  const stack = await startStack();
  try {
    const seen = await (await get(stack.url, '/env')).json();
    assert.deepEqual(envLeaks(seen, Object.values(MARKERS)), []);
    assert.doesNotMatch(JSON.stringify(seen), /dummy-/);
    assert.equal(seen.PORT, String(stack.appPort));
  } finally { stack.stop(); }
});

test('the gateway admits only the run token, answers identity itself, and keeps the token from the app', async () => {
  const stack = await startStack();
  try {
    assert.equal((await get(stack.url, '/', {})).status, 401);
    assert.equal((await get(stack.url, '/', { [TOKEN_HEADER]: 'wrong'.repeat(10) })).status, 401);
    assert.deepEqual(await (await get(stack.url, '/__planner/identity')).json(), { service: 'planner-endpoint', sha: SHA, runId: RUN });
    assert.equal((await get(stack.url, '/__planner/other')).status, 404);
    assert.equal((await fetch(new URL('/', stack.url), { method: 'DELETE', headers: { [TOKEN_HEADER]: TOKEN } })).status, 405);
    // The token arrives as the browser's host-scoped cookie; the app sees every other cookie but not that one.
    const seen = await (await get(stack.url, '/cookies', { cookie: `a=1; planner_token=${TOKEN}; b=2`, [TOKEN_HEADER]: TOKEN })).json();
    assert.equal(seen.cookie, 'a=1; b=2');
    assert.equal(seen.token, null);
  } finally { stack.stop(); }
});

test('the gateway shutdown signal needs the token', async () => {
  let shutdowns = 0;
  const stack = await startStack({ onShutdown: () => { shutdowns += 1; } });
  try {
    assert.equal((await fetch(new URL(SHUTDOWN_PATH, stack.url), { method: 'POST' })).status, 401);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(shutdowns, 0);
    assert.equal((await fetch(new URL(SHUTDOWN_PATH, stack.url), { method: 'POST', headers: { [TOKEN_HEADER]: TOKEN } })).status, 200);
    await until(() => shutdowns === 1, 'shutdown');
  } finally { stack.stop(); }
});

test('verification fails for an unavailable endpoint, a commit mismatch, another run, or an unapproved host', async () => {
  const stack = await startStack();
  try {
    assert.equal((await verify(stack)).sha, SHA);
    await assert.rejects(verify(stack, { sha: OTHER_SHA }), /serves commit 0123456789abcdef.* not the tested commit f{40}/);
    await assert.rejects(verify(stack, { runId: '99-1' }), /belongs to run 42-1, not 99-1/);
    await assert.rejects(verify(stack, { token: 'wrong'.repeat(10) }), /unavailable \(HTTP 401\)/);
    await assert.rejects(verify(stack, { allowLoopback: false }), /must be an https tunnel host/);
    await assert.rejects(verifyEndpoint({ url: 'https://evil.example.test', token: TOKEN, sha: SHA, runId: RUN, allowedHosts: ['*.trycloudflare.com'] }), /not in the allowed tunnel hosts/);
    await assert.rejects(verifyEndpoint({ url: 'http://example.test', token: TOKEN, sha: SHA, runId: RUN, allowedHosts: ['example.test'] }), /must be an https tunnel host/);
    const deadUrl = `http://127.0.0.1:${await freePort()}`;
    await assert.rejects(verify(stack, { url: deadUrl }), /endpoint is unavailable/);
  } finally { stack.stop(); }
  await assert.rejects(verify(stack), /endpoint is unavailable/, 'the endpoint went away after the app job stopped');
});

// The actual trusted Playwright MCP server, from the trusted checkout, speaking MCP over stdio. ---

function mcpClient(env) {
  const child = spawn(process.execPath, [path.join(root, 'node_modules/playwright/cli.js'), 'run-test-mcp-server', '--config', 'e2e/planner/remote.playwright.config.ts'], { cwd: root, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  let buffer = '';
  let id = 0;
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line) { const message = JSON.parse(line); waiting.get(message.id)?.(message); }
    }
  });
  const rpc = (method, params) => new Promise(resolve => { const n = ++id; waiting.set(n, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`); });
  return {
    async start() {
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'planner-test', version: '0' } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    },
    async tool(name, args = {}) {
      const { result, error } = await rpc('tools/call', { name, arguments: { intent: 'planner integration test', ...args } });
      assert.ok(!error && !result.isError, JSON.stringify(error ?? result));
      return result.content.map(part => part.text ?? '').join('\n');
    },
    stop: () => child.kill(),
  };
}

test('the trusted Playwright MCP server observes known page state in the isolated app', { timeout: 120_000 }, async () => {
  const stack = await startStack();
  const mcp = mcpClient({ ...plannerEnv, PLANNER_ENDPOINT_URL: stack.url, PLANNER_ENDPOINT_TOKEN: TOKEN });
  try {
    await mcp.start();
    // The trusted remote seed (no Clerk, no emulator) opens the app's public home page.
    const home = await mcp.tool('planner_setup_page', { seedFile: 'e2e/planner/remote-seeds/seed.spec.ts' });
    assert.match(home, /Page URL: http:\/\/127\.0\.0\.1:\d+\//);
    assert.match(home, /heading "Fix District fixture home"/);
    // Test-only auth in the fixture app, then a known signed-in state.
    await mcp.tool('browser_navigate', { url: new URL('/customer?fixture-signin=test-only', stack.url).href });
    const customer = await mcp.tool('browser_snapshot');
    assert.match(customer, /heading "Plan Ready"/);
    assert.match(customer, /FIXTURE-STATE-7731 for fixture-customer/);
    // Without the token the same browser could see nothing: the run token is what grants access.
    const denied = await get(stack.url, '/customer', {});
    assert.equal(denied.status, 401);
  } finally { mcp.stop(); stack.stop(); }
});

test('the trusted config refuses to start without a run endpoint', () => {
  const run = spawnSync(process.execPath, [path.join(root, 'node_modules/playwright/cli.js'), 'test', '--list', '--config', 'e2e/planner/remote.playwright.config.ts'], { cwd: root, encoding: 'utf8', env: { ...process.env, PLANNER_ENDPOINT_URL: '', PLANNER_ENDPOINT_TOKEN: '' } });
  assert.notEqual(run.status, 0);
  assert.match(run.stdout + run.stderr, /PLANNER_ENDPOINT_URL and PLANNER_ENDPOINT_TOKEN are required/);
});

// The workflow commands: a failed verification publishes nothing. -------------

const temp = () => mkdtempSync(path.join(tmpdir(), 'planner-verify-'));

async function workflowRun(command, { descriptor, manifestSha = SHA, phase, headSha = SHA, temp }) {
  mkdirSync(path.join(temp, 'planner-endpoint'), { recursive: true });
  writeFileSync(path.join(temp, 'planner-endpoint/endpoint.json'), JSON.stringify(descriptor));
  writeFileSync(path.join(temp, 'planner-endpoint/manifest.json'), JSON.stringify({ sha: manifestSha, files: [] }));
  const githubEnv = path.join(temp, 'github-env');
  writeFileSync(githubEnv, '');
  // Asynchronous: the gateway under test lives in this process, so it must keep serving.
  const run = await new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(here, 'planner-endpoint.mjs'), command], { env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, RUNNER_TEMP: temp, GITHUB_ENV: githubEnv, PHASE: phase, HEAD_SHA: headSha, RUN_ID: RUN,
      ENDPOINT_FILE: path.join(temp, 'planner-endpoint/endpoint.json'), MANIFEST_FILE: path.join(temp, 'planner-endpoint/manifest.json'), PLANNER_ALLOW_LOOPBACK: 'true',
    } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', d => { stdout += d; }); child.stderr.on('data', d => { stderr += d; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
  return { ...run, githubEnv: readFileSync(githubEnv, 'utf8'), marker: path.join(temp, 'planner-verify', `verified-${phase}.json`) };
}

test('workflow verify: unavailable endpoint or commit mismatch fails before any plan can be published', async () => {
  const stack = await startStack();
  const good = { url: stack.url, token: TOKEN, sha: SHA };
  try {
    const ok = await workflowRun('verify', { descriptor: good, phase: 'pre', temp: temp() });
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok(existsSync(ok.marker));
    assert.match(ok.githubEnv, new RegExp(`PLANNER_ENDPOINT_URL=${stack.url}\\nPLANNER_ENDPOINT_TOKEN=${TOKEN}`));
    assert.match(ok.stdout, /::add-mask::t{48}/);

    const mismatch = await workflowRun('verify', { descriptor: good, phase: 'pre', headSha: OTHER_SHA, temp: temp() });
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /published commit 0123456789abcdef.* not the tested commit f{40}/);
    assert.ok(!existsSync(mismatch.marker));
    assert.equal(mismatch.githubEnv, '', 'no endpoint credentials are exported on failure');

    const staleManifest = await workflowRun('verify', { descriptor: good, phase: 'pre', manifestSha: OTHER_SHA, temp: temp() });
    assert.equal(staleManifest.status, 1);
    assert.match(staleManifest.stderr, /manifest is for a different commit/);

    const unavailable = await workflowRun('verify', { descriptor: { ...good, url: `http://127.0.0.1:${await freePort()}` }, phase: 'post', temp: temp() });
    assert.equal(unavailable.status, 1);
    assert.match(unavailable.stderr, /endpoint is unavailable/);
    assert.ok(!existsSync(unavailable.marker));
  } finally { stack.stop(); }
  // The descriptor claims the tested commit, but the gateway attests another one.
  const other = await startStack({ sha: OTHER_SHA });
  try {
    const run = await workflowRun('verify', { descriptor: { url: other.url, token: TOKEN, sha: SHA }, phase: 'post', temp: temp() });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /serves commit f{40}, not the tested commit 0123456789abcdef/);
    assert.ok(!existsSync(run.marker));
  } finally { other.stop(); }
});

test('the live tunnel step fails closed until a tunnel exists', () => {
  const run = spawnSync(process.execPath, [path.join(here, 'planner-endpoint.mjs'), 'tunnel'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /No run-scoped tunnel is configured/);
});
