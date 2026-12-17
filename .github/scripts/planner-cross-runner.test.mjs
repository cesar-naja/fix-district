import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGateway, IDENTITY_PATH, TOKEN_HEADER } from './planner-endpoint.mjs';
import { KNOWN_HEADING, releaseApp, runBrowserCheck, stopsServing } from './planner-cross-runner.mjs';

// LOCAL ONLY. Both "runners" are processes on this machine and the endpoint is
// plain loopback HTTP, so a pass here proves the fixture code, not a cross-runner
// connection. The cross-runner proof is planner-tunnel-fixture.yml in GitHub Actions.

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const endpointScript = path.join(here, 'planner-endpoint.mjs');
const SHA = '0123456789abcdef0123456789abcdef01234567';
const RUN = '77-1';
const TOKEN = 'k'.repeat(48);

const freePort = () => new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
async function until(check, what) {
  for (let i = 0; i < 100; i++) { try { if (await check()) return; } catch { /* not yet */ } await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error(`Timed out waiting for ${what}.`);
}

function run(args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', d => { stdout += d; }); child.stderr.on('data', d => { stderr += d; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

test('browser check (local): bad endpoints block, MCP sees the heading, the endpoint stops after cleanup', { timeout: 180_000 }, async () => {
  const appPort = await freePort();
  const app = spawn(process.execPath, [path.join(here, 'fixtures/planner/fixture-app.mjs')], { env: { PATH: process.env.PATH, PORT: String(appPort) }, stdio: 'ignore' });
  let server;
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${appPort}/`)).ok, 'the fixture app');
    server = createGateway({ upstreamPort: appPort, token: TOKEN, sha: SHA, runId: RUN, onShutdown: () => { server.close(); server.closeAllConnections(); } });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    const lines = [];
    const inputs = {
      root, descriptor: { url, sha: SHA, runId: RUN }, manifest: { sha: SHA, files: [] },
      token: TOKEN, sha: SHA, runId: RUN, allowLoopback: true,
      unavailableUrl: `http://127.0.0.1:${await freePort()}`,
      stopTimeoutMs: 20_000, log: line => lines.push(line),
    };
    await assert.rejects(runBrowserCheck({ ...inputs, manifest: { sha: 'f'.repeat(40), files: [] } }), /published test file manifest/);
    await assert.rejects(runBrowserCheck({ ...inputs, descriptor: { ...inputs.descriptor, runId: 'other-run' } }), /published endpoint descriptor/);
    await assert.rejects(releaseApp({ ...inputs, descriptor: { ...inputs.descriptor, runId: 'other-run' }, runId: 'other-run' }), /belongs to run/);
    assert.equal(lines.length, 0, 'invalid artifacts fail before Playwright starts');

    const passed = await runBrowserCheck(inputs);
    assert.equal(passed.length, lines.length);
    for (const expected of ['wrong token blocks', 'unavailable endpoint blocks', 'commit mismatch (published commit) blocks', 'commit mismatch (endpoint attests another commit) blocks', 'run ID mismatch blocks', `observed the heading "${KNOWN_HEADING}"`, 'endpoint stopped serving after cleanup']) {
      assert.ok(passed.some(line => line.includes(expected)), `missing: ${expected}\n${passed.join('\n')}`);
    }
    // Order: every block happens before the browser session starts.
    assert.ok(passed.findIndex(line => line.includes('run ID mismatch')) < passed.findIndex(line => line.includes('MCP observed')));
    assert.ok(!lines.join('\n').includes(TOKEN), 'the token is never logged');
    await assert.rejects(fetch(new URL(IDENTITY_PATH, url), { headers: { [TOKEN_HEADER]: TOKEN } }), 'nothing serves after cleanup');
  } finally { app.kill(); server?.close(); server?.closeAllConnections(); }
});

test('stopsServing rejects an endpoint that still responds with unauthorized', async () => {
  const server = createGateway({ upstreamPort: 1, token: TOKEN, sha: SHA, runId: RUN });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(new URL(IDENTITY_PATH, url))).status, 401);
    await assert.rejects(stopsServing({ url, timeoutMs: 200 }), /still serving after cleanup/);
  } finally { server.close(); server.closeAllConnections(); }
});

test('workflow commands: the run token stays out of the published files, and shutdown releases the app job', { timeout: 60_000 }, async () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'planner-fixture-cli-'));
  mkdirSync(path.join(temp, 'public'));
  const env = {
    RUNNER_TEMP: temp, HEAD_SHA: SHA, RUN_ID: RUN, APP_PORT: String(await freePort()), GATEWAY_PORT: String(await freePort()), RUN_TOKEN: TOKEN,
    DESCRIPTOR_FILE: path.join(temp, 'private/descriptor.json'), DONE_FILE: path.join(temp, 'private/done'),
    ENDPOINT_FILE: path.join(temp, 'public/endpoint.json'), PLANNER_ENDPOINT_URL: 'https://example.trycloudflare.com',
  };
  const gateway = spawn(process.execPath, [endpointScript, 'gateway'], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env }, stdio: 'ignore' });
  try {
    await until(() => existsSync(env.DESCRIPTOR_FILE) && readFileSync(env.DESCRIPTOR_FILE, 'utf8').length > 0, 'the gateway descriptor');
    const identity = await fetch(`http://127.0.0.1:${env.GATEWAY_PORT}${IDENTITY_PATH}`, { headers: { [TOKEN_HEADER]: TOKEN } });
    assert.equal((await identity.json()).sha, SHA, 'the gateway uses the supplied run token');

    assert.equal((await run([endpointScript, 'publish'], env)).status, 0);
    const published = readFileSync(env.ENDPOINT_FILE, 'utf8');
    assert.deepEqual(JSON.parse(published), { url: 'https://example.trycloudflare.com', sha: SHA, runId: RUN });
    for (const file of readdirSync(path.join(temp, 'public'))) assert.ok(!readFileSync(path.join(temp, 'public', file), 'utf8').includes(TOKEN));

    // `hold` returns once the Planner side sends shutdown, and the gateway exits.
    const hold = run([endpointScript, 'hold'], { ...env, HOLD_MINUTES: '1' });
    await new Promise(resolve => setTimeout(resolve, 500));
    // Point the (token-less) descriptor at the local gateway; the token comes from RUN_TOKEN.
    writeFileSync(env.ENDPOINT_FILE, JSON.stringify({ url: `http://127.0.0.1:${env.GATEWAY_PORT}`, sha: SHA, runId: RUN }));
    assert.equal((await run([endpointScript, 'shutdown'], env)).status, 0);
    assert.equal((await hold).status, 0);
    assert.ok(existsSync(env.DONE_FILE));
    await until(() => gateway.exitCode !== null, 'the gateway to exit');
  } finally { gateway.kill(); }
});

// The fixture workflow's shape. ----------------------------------------------

let YAML;
try { YAML = (await import('yaml')).default; } catch { /* transitive dev dependency */ }

test('fixture workflow: no secrets, token only via job output, bounded waits, always-cleanup', { skip: !YAML && 'yaml package unavailable' }, () => {
  const file = path.join(root, '.github/workflows/planner-tunnel-fixture.yml');
  const text = readFileSync(file, 'utf8');
  const workflow = YAML.parse(text);
  const code = text.replace(/^\s*#.*$/gm, '');
  assert.deepEqual(Object.keys(workflow.on).sort(), ['pull_request', 'workflow_dispatch']);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.doesNotMatch(code, /secrets\.|JIRA|ANTHROPIC|CLERK|claude-code-action|id-token|PLAYWRIGHT_PLANNER_ENABLED|temporary-clerk-app/i);
  // The live Planner workflow is not wired in.
  assert.doesNotMatch(code, /playwright-planner\.yml|jira-claude/);
  // Cloudflared is pinned and checksum-verified.
  assert.match(workflow.env.CLOUDFLARED_VERSION, /^\d{4}\.\d+\.\d+$/);
  assert.match(workflow.env.CLOUDFLARED_SHA256, /^[0-9a-f]{64}$/);
  assert.match(code, /sha256sum -c/);
  assert.equal(workflow.env.PLANNER_TUNNEL_HOSTS, '*.trycloudflare.com');

  const { jobs } = workflow;
  // The token is generated once and handed to both runners as a job output, never an artifact.
  assert.match(JSON.stringify(jobs.prepare.outputs), /steps\.token\.outputs\.value/);
  for (const name of ['app', 'browser']) {
    assert.deepEqual([].concat(jobs[name].needs), ['prepare']);
    assert.doesNotMatch(JSON.stringify(jobs[name].env ?? {}), /runner\.temp/);
    assert.match(jobs[name].steps[0].run, /RUNNER_TEMP[\s\S]*GITHUB_ENV/);
    assert.match(jobs[name].steps[1].run, /add-mask::\$RUN_TOKEN/);
  }
  assert.ok(![].concat(jobs.browser.needs).includes('app'), 'the runners run concurrently');
  assert.match(code, /grep -rqF -- "\$RUN_TOKEN"/);
  const uploads = jobs.app.steps.filter(step => step.uses?.startsWith('actions/upload-artifact'));
  assert.equal(uploads.length, 1);
  assert.doesNotMatch(uploads[0].with.path, /private|descriptor/);
  // Bounded waits everywhere, and cleanup runs even on failure.
  for (const name of ['prepare', 'app', 'browser', 'result']) assert.ok(jobs[name]['timeout-minutes'] <= 20, name);
  assert.match(JSON.stringify(jobs.app.steps), /HOLD_MINUTES=12/);
  const preflight = jobs.app.steps.findIndex(step => step.name === 'Verify the gateway on the app runner');
  const tunnel = jobs.app.steps.findIndex(step => step.id === 'tunnel');
  assert.ok(preflight >= 0 && preflight < tunnel);
  assert.match(jobs.app.steps[preflight].run, /127\.0\.0\.1:\$GATEWAY_PORT\/__planner\/identity/);
  assert.match(jobs.app.steps[tunnel].run, /--max-time 5[\s\S]*--write-out '%\{http_code\}'/);
  assert.equal(jobs.app.steps[tunnel]['timeout-minutes'], 4);
  assert.match(jobs.app.steps[tunnel].run, /readiness_seconds=75/);
  assert.match(jobs.app.steps[tunnel].run, /deadline=\$\(\(SECONDS \+ readiness_seconds\)\)[\s\S]*while \(\( SECONDS < deadline \)\)/);
  assert.match(jobs.app.steps[tunnel].run, /for startup in 1 2; do/);
  assert.match(jobs.app.steps[tunnel].run, /timeout 3 getent ahostsv4 "\$hostname"/);
  assert.match(jobs.app.steps[tunnel].run, /--max-time 4[\s\S]*https:\/\/dns\.google\/resolve/);
  assert.match(jobs.app.steps[tunnel].run, /\[ "\$curl_exit" = 6 \] && kill -0 "\$connector_pid"[\s\S]*compare_dns "\$\{url#https:\/\/\}"/);
  assert.match(jobs.app.steps[tunnel].run, /2>"\$prefix\.stderr"/);
  assert.match(jobs.app.steps[tunnel].run, /kill -0 "\$connector_pid"[\s\S]*exited with code \$exit_code before reporting a URL/);
  assert.match(jobs.app.steps[tunnel].run, /wait "\$connector_pid" 2>\/dev\/null \|\| true[\s\S]*Retrying tunnel startup once/);
  const diagnostics = jobs.app.steps[tunnel + 1];
  assert.match(diagnostics.run, /cloudflared-1\.stderr.*cloudflared-2\.stderr/);
  assert.equal(diagnostics.if, "${{ failure() && steps.tunnel.outcome == 'failure' }}");
  assert.match(diagnostics.run, /replaceAll\(token, '\[redacted\]'\)/);
  const cleanup = jobs.app.steps.at(-1);
  assert.equal(cleanup.if, '${{ always() }}');
  assert.match(cleanup.run, /pkill -f cloudflared/);
  assert.equal(jobs.browser.steps.at(-1).if, '${{ failure() || cancelled() }}');
  assert.match(jobs.browser.steps.at(-1).run, /planner-cross-runner\.mjs cleanup/);
  // Read-only API access for the browser runner only.
  assert.deepEqual(jobs.browser.permissions, { contents: 'read', actions: 'read' });
  assert.deepEqual(jobs.app.permissions, { contents: 'read' });
  // The result job needs both runners to succeed.
  assert.match(jobs.result.steps[0].run, /test "\$APP" = "success"[\s\S]*test "\$BROWSER" = "success"/);
});
