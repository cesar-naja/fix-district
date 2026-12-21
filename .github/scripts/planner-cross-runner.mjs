import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mcpClient } from './planner-mcp-client.mjs';
import { IDENTITY_PATH, SHUTDOWN_PATH, TOKEN_HEADER, verifyEndpoint } from './planner-endpoint.mjs';

// Fixture-only browser-runner check for planner-tunnel-fixture.yml. It needs no
// Jira, Claude or Clerk. It proves that the trusted Playwright MCP server on one
// runner can browse the fixture app on another, and that every bad endpoint
// blocks the handoff.

const here = path.dirname(fileURLToPath(import.meta.url));
const endpointScript = path.join(here, 'planner-endpoint.mjs');
export const KNOWN_HEADING = 'Fix District fixture home';

// Runs the real `planner-endpoint.mjs verify`. The handoff is open only when it
// exits 0 and writes its marker.
function runVerify({ descriptor, manifest, headSha, runId, token, phase, allowedHosts, allowLoopback }) {
  const temp = mkdtempSync(path.join(tmpdir(), 'planner-fixture-'));
  writeFileSync(path.join(temp, 'endpoint.json'), JSON.stringify(descriptor));
  writeFileSync(path.join(temp, 'manifest.json'), JSON.stringify(manifest));
  const githubEnv = path.join(temp, 'github-env');
  writeFileSync(githubEnv, '');
  return new Promise(resolve => {
    const child = spawn(process.execPath, [endpointScript, 'verify'], {
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, RUNNER_TEMP: temp, GITHUB_ENV: githubEnv, PHASE: phase, HEAD_SHA: headSha, RUN_ID: runId, RUN_TOKEN: token,
        ENDPOINT_FILE: path.join(temp, 'endpoint.json'), MANIFEST_FILE: path.join(temp, 'manifest.json'),
        PLANNER_TUNNEL_HOSTS: allowedHosts, ...(allowLoopback ? { PLANNER_ALLOW_LOOPBACK: 'true' } : {}),
      },
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stderr, open: existsSync(path.join(temp, 'planner-verify', `verified-${phase}.json`)), exported: readFileSync(githubEnv, 'utf8') }));
  });
}

export async function stopsServing({ url, timeoutMs = 90_000 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(new URL(IDENTITY_PATH, url), { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
      if (response.status === 530 && /\b1033\b/.test(await response.text())) return 'Cloudflare error 1033';
      await response.body?.cancel();
    } catch (error) {
      const code = error.cause?.code;
      if (code === 'ENOTFOUND' || code === 'ECONNREFUSED') return code;
    }
    await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(2_000, deadline - Date.now()))));
  }
  throw new Error('The endpoint was still serving after cleanup.');
}

function checkPublishedFiles({ descriptor, manifest, sha, runId }) {
  if (descriptor?.sha !== sha || descriptor.runId !== runId) {
    throw new Error('The published endpoint descriptor does not match the tested commit and run.');
  }
  if (Object.hasOwn(descriptor, 'token')) throw new Error('The published endpoint descriptor contains a token.');
  if (manifest?.sha !== sha || !Array.isArray(manifest.files)) {
    throw new Error('The published test file manifest is missing or does not match the tested commit.');
  }
}

export async function releaseApp({ descriptor, manifest, sha, runId, token, allowedHosts, allowLoopback }) {
  checkPublishedFiles({ descriptor, manifest, sha, runId });
  const { url } = descriptor;
  await verifyEndpoint({ url, token, sha, runId, allowedHosts, allowLoopback });
  const response = await fetch(new URL(SHUTDOWN_PATH, url), {
    method: 'POST',
    headers: { [TOKEN_HEADER]: token },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || (await response.json())?.ok !== true) {
    throw new Error('The fixture gateway did not acknowledge shutdown.');
  }
}

// Returns the list of checks that passed and throws on the first failure.
export async function runBrowserCheck({ root, descriptor, manifest, token, sha, runId, allowedHosts, allowLoopback = false, unavailableUrl, signedIn, log = () => {}, stopTimeoutMs }) {
  checkPublishedFiles({ descriptor, manifest, sha, runId });
  const { url } = descriptor;
  const other = sha === 'f'.repeat(40) ? 'e'.repeat(40) : 'f'.repeat(40);
  const passed = [];
  const pass = name => { passed.push(name); log(`ok: ${name}`); };
  const base = { descriptor, manifest, headSha: sha, runId, token, phase: 'pre', allowedHosts, allowLoopback };
  const mustBlock = async (name, overrides, message) => {
    const run = await runVerify({ ...base, ...overrides });
    if (run.status === 0 || run.open || run.exported) throw new Error(`${name} did not block the handoff.`);
    if (!message.test(run.stderr)) throw new Error(`${name} blocked for the wrong reason: ${run.stderr.trim()}`);
    pass(`${name} blocks the handoff`);
  };

  // Every bad endpoint must block before any browser session starts.
  await mustBlock('wrong token', { token: 'wrong-token'.repeat(5) }, /unavailable \(HTTP 401\)/);
  await mustBlock('unavailable endpoint', { descriptor: { ...descriptor, url: unavailableUrl } }, /endpoint is unavailable/);
  await mustBlock('commit mismatch (published commit)', { headSha: other }, /published commit .* not the tested commit/);
  await mustBlock('commit mismatch (endpoint attests another commit)', { descriptor: { ...descriptor, sha: other }, manifest: { ...manifest, sha: other }, headSha: other }, /serves commit .* not the tested commit/);
  await mustBlock('run ID mismatch', { runId: `${runId}-other` }, /belongs to run .* not /);

  // The real handoff: verify, then drive the trusted MCP server.
  const ready = await runVerify(base);
  if (ready.status !== 0 || !ready.open) throw new Error(`The good endpoint was blocked: ${ready.stderr.trim()}`);
  pass('verified run ID and commit SHA');
  const mcp = mcpClient({ root, env: { ...process.env, RUN_TOKEN: '', PLANNER_ENDPOINT_URL: url, PLANNER_ENDPOINT_TOKEN: token } });
  try {
    await mcp.start();
    const page = await mcp.tool('planner_setup_page', { seedFile: 'e2e/planner/remote-seeds/seed.spec.ts' });
    if (signedIn) {
      if (!page.includes('navigation "Primary"')) throw new Error('MCP did not observe the signed-out homepage navigation.');
      pass('MCP observed the signed-out homepage');
    } else {
      if (!page.includes('heading "' + KNOWN_HEADING + '"')) throw new Error('MCP did not observe the heading "' + KNOWN_HEADING + '".');
      pass('MCP observed the heading "' + KNOWN_HEADING + '"');
    }
  } catch (error) {
    if (signedIn) throw new Error('Playwright MCP could not verify the signed-out homepage.');
    throw error;
  } finally { mcp.stop(); }
  const after = await runVerify({ ...base, phase: 'post' });
  if (after.status !== 0) throw new Error(`The endpoint failed post-run verification: ${after.stderr.trim()}`);
  pass('re-verified after the browser session');

  // Optional signed-in checks. A failure is reported as BLOCKED, but cleanup below still runs.
  let blocked;
  if (signedIn) {
    try { for (const line of await signedIn()) pass(line); } catch (error) { blocked = error; log(`BLOCKED: signed-in check: ${error.message}`); }
  }

  // Cleanup: release the app, then confirm the endpoint stops serving.
  await releaseApp({ descriptor, manifest, sha, runId, token, allowedHosts, allowLoopback });
  pass(`endpoint stopped serving after cleanup (${await stopsServing({ url, timeoutMs: stopTimeoutMs })})`);
  if (blocked) throw Object.assign(new Error(`Signed-in check BLOCKED: ${blocked.message}`), { passed });
  return passed;
}

// ---------------------------------------------------------------------------
// Workflow command. The run token comes from RUN_TOKEN; the descriptor holds none.
// ---------------------------------------------------------------------------

function endpointInputs() {
  return {
    descriptor: JSON.parse(readFileSync(process.env.ENDPOINT_FILE, 'utf8')),
    manifest: JSON.parse(readFileSync(process.env.MANIFEST_FILE, 'utf8')),
    token: process.env.RUN_TOKEN,
    sha: process.env.HEAD_SHA,
    runId: process.env.RUN_ID,
    allowedHosts: (process.env.PLANNER_TUNNEL_HOSTS ?? '').split(',').map(host => host.trim()).filter(Boolean),
  };
}

const command = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) ? process.argv[2] : undefined;
if (command === 'cleanup' && existsSync(process.env.ENDPOINT_FILE ?? '') && existsSync(process.env.MANIFEST_FILE ?? '')) {
  try {
    await releaseApp(endpointInputs());
  } catch {
    console.warn('The browser runner could not release the app. The app runner will use its cleanup timeout.');
  }
}

if (command === 'browser') {
  const summary = process.env.GITHUB_STEP_SUMMARY;
  const lines = [];
  const finish = (heading, status) => {
    if (summary) appendFileSync(summary, `## ${heading}\n\n${lines.map(line => `- ${line}`).join('\n')}\n`);
    process.exitCode = status;
  };
  const root = path.resolve(here, '../..');
  const log = line => { lines.push(line); console.log(line); };
  const inputs = endpointInputs();
  // SIGNED_IN=true adds the disposable customer/technician checks. The Clerk
  // secret never reaches this runner: sessions come from tickets served through
  // the authenticated tunnel and live only in a private directory removed below.
  const signedIn = process.env.SIGNED_IN === 'true' ? async () => {
    const { chromium } = await import('playwright');
    const { establishSessions, removeSessions } = await import('./planner-sessions.mjs');
    const { runSignedInCheck } = await import('./planner-signed-in.mjs');
    const sessionsDir = process.env.PLANNER_SESSIONS_DIR;
    try {
      const { fixture } = await establishSessions({ url: inputs.descriptor.url, token: inputs.token, sessionsDir, launch: () => chromium.launch(), log });
      return await runSignedInCheck({ root, url: inputs.descriptor.url, token: inputs.token, sessionsDir, fixture, log });
    } finally { removeSessions(sessionsDir); }
  } : undefined;
  try {
    await runBrowserCheck({
      ...inputs, root, signedIn,
      unavailableUrl: `https://planner-fixture-unavailable-${process.env.RUN_ID}.trycloudflare.com`,
      log,
    });
    finish('Cross-runner Playwright MCP check: passed', 0);
  } catch (error) {
    lines.push(`FAILED: ${error.message}`);
    console.error(error.message);
    finish(error.message.startsWith('Signed-in check BLOCKED') ? 'Cross-runner Playwright MCP check: signed-in check BLOCKED' : 'Cross-runner Playwright MCP check: FAILED', 1);
  }
}
