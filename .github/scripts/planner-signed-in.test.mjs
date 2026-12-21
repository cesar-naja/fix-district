import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createGateway, IDENTITY_PATH, SETUP_PREFIX, TOKEN_HEADER, verifyEndpoint } from './planner-endpoint.mjs';
import { releaseApp, runBrowserCheck, stopsServing } from './planner-cross-runner.mjs';
import { establishSessions, removeSessions, scrub, SessionError, sessionSecrets, validateFixture } from './planner-sessions.mjs';
import { preflightRoles, runSignedInCheck } from './planner-signed-in.mjs';
import { credentialLeak, fixtureContext, gateDecision } from './playwright-planner.mjs';
import { publicAddresses, publishedTunnelUrl, tunnelHostname } from './planner-tunnel-dns.mjs';

// LOCAL ONLY. Fixture app with fixture sign-in tickets, loopback HTTP, no Clerk,
// no tunnel. It proves the code paths (separate contexts, per-origin cookies,
// MCP projects, cleanup, blocked reporting), not that Clerk accepts a sign-in on
// a trycloudflare.com hostname. That is only checked by planner-signed-in-fixture.yml.

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const SHA = '0123456789abcdef0123456789abcdef01234567';
const RUN = '88-1';
const TOKEN = 'z'.repeat(48);
const MARKER = 'mk42';
const REPAIR_ID = 'b'.repeat(40);

const freePort = () => new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
async function until(check, what) {
  for (let i = 0; i < 100; i++) { try { if (await check()) return; } catch { /* not yet */ } await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error(`Timed out waiting for ${what}.`);
}

// Stand-in for the setup side: same routes and shapes as e2e/planner/tunnel-setup/server.ts.
function startSetupStub({ repairId = REPAIR_ID, fixture = {} } = {}) {
  let n = 0;
  const stub = { tickets: 0 };
  const server = http.createServer((req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/fixture') {
      return reply(200, { repairId, marker: MARKER, brand: 'Tunnel Fixture', model: `Model ${MARKER}`, description: 'Synthetic.', publishableKey: 'pk_test_dummy', frontendApi: 'dummy.clerk.accounts.dev', testingToken: 'testing-token-dummy-0001', ...fixture });
    }
    if (req.method === 'POST' && req.url === '/ticket') {
      stub.tickets += 1;
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => reply(200, { ticket: `ticket-${JSON.parse(body).role}-${++n}` }));
      return;
    }
    reply(404, { error: 'not found' });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(Object.assign(stub, { server, port: server.address().port }))));
}

async function startStack({ repairId, fixture } = {}) {
  const appPort = await freePort();
  const app = spawn(process.execPath, [path.join(here, 'fixtures/planner/fixture-app.mjs')], { env: { PATH: process.env.PATH, PORT: String(appPort), FIXTURE_REPAIR_ID: REPAIR_ID, FIXTURE_MARKER: MARKER, FIXTURE_SIGNED_IN: 'true' }, stdio: 'ignore' });
  await until(async () => (await fetch(`http://127.0.0.1:${appPort}/`)).ok, 'the fixture app');
  const setup = await startSetupStub({ repairId, fixture });
  const gateway = createGateway({ upstreamPort: appPort, setupPort: setup.port, token: TOKEN, sha: SHA, runId: RUN, onShutdown: () => { gateway.close(); gateway.closeAllConnections(); } });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${gateway.address().port}`;
  return { url, setup, stop: () => { app.kill(); setup.server.close(); setup.server.closeAllConnections(); gateway.close(); gateway.closeAllConnections(); } };
}

// The fixture's "Clerk": consume the single-use ticket to get a role cookie.
const fixtureSignIn = async (page, ticket) => {
  const response = await page.request.get(`/fixture-signin?role=${ticket.split('-')[1]}&ticket=${ticket}`);
  if (!response.ok()) throw new Error(`fixture sign-in refused ticket ${ticket} (HTTP ${response.status()})`);
};
const fixtureOptions = { prepare: async () => {}, signIn: fixtureSignIn, requiredCookie: /^fixture_role$/ };
const tempDir = () => mkdtempSync(path.join(tmpdir(), 'planner-sessions-'));

test('the gateway reaches the setup side only with the run token, only under its own prefix', async () => {
  const stack = await startStack();
  try {
    const get = (pathname, headers = { [TOKEN_HEADER]: TOKEN }) => fetch(new URL(pathname, stack.url), { headers, redirect: 'manual' });
    assert.equal((await get(`${SETUP_PREFIX}/fixture`, {})).status, 401);
    const fixture = await (await get(`${SETUP_PREFIX}/fixture`)).json();
    assert.equal(fixture.repairId, REPAIR_ID);
    assert.equal((await get('/__planner/setup')).status, 404, 'the bare prefix is not a route');
    assert.equal((await get('/__planner/other')).status, 404);
    assert.ok(!(await (await get('/fixture')).text()).includes(REPAIR_ID), 'the setup side is not exposed at the root');
  } finally { stack.stop(); }
  // Without a setup side configured, the prefix is simply reserved.
  const plain = createGateway({ upstreamPort: 1, token: TOKEN, sha: SHA, runId: RUN });
  await new Promise(resolve => plain.listen(0, '127.0.0.1', resolve));
  try {
    assert.equal((await fetch(`http://127.0.0.1:${plain.address().port}${SETUP_PREFIX}/fixture`, { headers: { [TOKEN_HEADER]: TOKEN } })).status, 404);
  } finally { plain.close(); plain.closeAllConnections(); }
});

test('sessions: one separate context per role, cookies on the endpoint origin, nothing sensitive logged, files removed', { timeout: 120_000 }, async () => {
  const stack = await startStack();
  const sessionsDir = tempDir();
  const lines = [];
  try {
    const { fixture } = await establishSessions({ url: stack.url, token: TOKEN, sessionsDir, launch: () => chromium.launch(), log: line => lines.push(line), ...fixtureOptions });
    assert.equal(fixture.repairId, REPAIR_ID);
    const origin = new URL(stack.url);
    const state = role => JSON.parse(readFileSync(path.join(sessionsDir, `${role}.json`), 'utf8'));
    for (const role of ['customer', 'technician']) {
      const cookies = state(role).cookies;
      assert.ok(cookies.every(cookie => cookie.domain === origin.hostname), 'every cookie is for the endpoint origin');
      assert.equal(cookies.find(cookie => cookie.name === 'fixture_role')?.value, role);
      assert.ok(cookies.some(cookie => cookie.name === 'planner_token'));
    }
    assert.notEqual(readFileSync(path.join(sessionsDir, 'customer.json'), 'utf8'), readFileSync(path.join(sessionsDir, 'technician.json'), 'utf8'));
    if (process.platform !== 'win32') assert.equal(statSync(path.join(sessionsDir, 'customer.json')).mode & 0o077, 0, 'private files');
    const logged = lines.join('\n');
    assert.ok(!logged.includes(TOKEN) && !/ticket-/.test(logged) && !logged.includes('testing-token'), 'no token, ticket or testing token in logs');
    assert.equal(lines.length, 2);
  } finally { stack.stop(); removeSessions(sessionsDir); }
  assert.ok(!existsSync(sessionsDir), 'session state is removed');
});

test('sessions: a Clerk-side failure is reported exactly, scrubbed, and leaves no state behind', { timeout: 120_000 }, async () => {
  const stack = await startStack();
  const sessionsDir = tempDir();
  try {
    const failing = async (page, ticket) => { throw new Error(`Clerk: Failed to sign in: origin not allowed for ticket=${ticket} jwt eyJhbGciOi.eyJzdWIiOi.c2ln`); };
    await assert.rejects(
      establishSessions({ url: stack.url, token: TOKEN, sessionsDir, launch: () => chromium.launch(), ...fixtureOptions, signIn: failing }),
      error => {
        assert.ok(error instanceof SessionError);
        assert.match(error.message, /Could not sign in the customer through 127\.0\.0\.1: Clerk: Failed to sign in: origin not allowed/);
        assert.match(error.message, /page: 127\.0\.0\.1:\d+\//);
        assert.ok(!/ticket-customer/.test(error.message) && !/eyJ/.test(error.message) && !error.message.includes(TOKEN));
        return true;
      },
    );
    assert.ok(!existsSync(sessionsDir), 'partial session state is removed');
    // A sign-in that sets no cookie for the endpoint origin is not accepted.
    await assert.rejects(
      establishSessions({ url: stack.url, token: TOKEN, sessionsDir, launch: () => chromium.launch(), ...fixtureOptions, signIn: async () => {}, requiredCookie: /^fixture_role$/ }),
      /did not stay signed in|waitForURL|Could not sign in the customer/,
    );
  } finally { stack.stop(); removeSessions(sessionsDir); }
});

test('scrub removes JWTs, query values, Clerk keys and known secrets', () => {
  const out = scrub('GET /x?__clerk_db_jwt=abc123&a=b eyJhbGciOi.eyJzdWIiOi.c2ln sk_test_AbCdEf123456 pk_test_ZZZ999 my-secret-value-1', ['my-secret-value-1']);
  assert.doesNotMatch(out, /abc123|eyJ|AbCdEf|ZZZ999|my-secret/);
});

test('signed-in check through MCP: customer opens the repair and is denied the technician view, technician opens it, signed-out is sent to sign in', { timeout: 240_000 }, async () => {
  const stack = await startStack();
  const sessionsDir = tempDir();
  const lines = [];
  try {
    const { fixture } = await establishSessions({ url: stack.url, token: TOKEN, sessionsDir, launch: () => chromium.launch(), ...fixtureOptions });
    const passed = await runSignedInCheck({ root, url: stack.url, token: TOKEN, sessionsDir, fixture, log: line => lines.push(line) });
    assert.deepEqual(passed, [
      'customer opened their seeded repair',
      'customer was denied the technician view',
      'technician opened the same repair in the technician view',
      'signed-out context was sent to sign in from every protected page',
    ]);
    assert.ok(!lines.join('\n').includes(TOKEN));
    // The check is real: a repair the customer does not own is not "opened".
    await assert.rejects(runSignedInCheck({ root, url: stack.url, token: TOKEN, sessionsDir, fixture: { ...fixture, repairId: 'c'.repeat(40) } }), /customer could not open their seeded repair/);
    // A missing state file makes MCP fail. Only the safe operation name should surface.
    rmSync(path.join(sessionsDir, 'customer.json'));
    await assert.rejects(
      runSignedInCheck({ root, url: stack.url, token: TOKEN, sessionsDir, fixture }),
      { message: 'Playwright MCP failed during planner_setup_page.' },
    );
  } finally { stack.stop(); removeSessions(sessionsDir); }
});

test('browser check with signed-in checks: success, and a blocked sign-in still cleans up and reports BLOCKED', { timeout: 300_000 }, async () => {
  const run = async signInOverride => {
    const stack = await startStack();
    const sessionsDir = tempDir();
    const lines = [];
    const inputs = {
      root, descriptor: { url: stack.url, sha: SHA, runId: RUN }, manifest: { sha: SHA, files: [] }, token: TOKEN, sha: SHA, runId: RUN,
      allowLoopback: true, unavailableUrl: `http://127.0.0.1:${await freePort()}`, stopTimeoutMs: 20_000, log: line => lines.push(line),
      signedIn: async () => {
        try {
          const { fixture } = await establishSessions({ url: stack.url, token: TOKEN, sessionsDir, launch: () => chromium.launch(), ...fixtureOptions, ...(signInOverride ? { signIn: signInOverride } : {}) });
          return await runSignedInCheck({ root, url: stack.url, token: TOKEN, sessionsDir, fixture });
        } finally { removeSessions(sessionsDir); }
      },
    };
    try {
      const result = await runBrowserCheck(inputs).then(passed => ({ passed }), error => ({ error }));
      assert.ok(!existsSync(sessionsDir), 'sessions are removed either way');
      await assert.rejects(fetch(new URL(IDENTITY_PATH, stack.url), { headers: { [TOKEN_HEADER]: TOKEN } }), 'the endpoint stops serving either way');
      assert.ok(!lines.join('\n').includes(TOKEN));
      return { ...result, lines };
    } finally { stack.stop(); }
  };

  const ok = await run();
  assert.equal(ok.error, undefined, ok.error?.message);
  for (const expected of ['observed the signed-out homepage', 'customer opened their seeded repair', 'technician opened the same repair', 'signed-out context was sent to sign in', 'endpoint stopped serving after cleanup']) {
    assert.ok(ok.passed.some(line => line.includes(expected)), expected);
  }
  const blocked = await run(async () => { throw new Error('Clerk: Failed to sign in: Frontend API rejected the origin'); });
  assert.match(blocked.error?.message ?? '', /^Signed-in check BLOCKED: Could not sign in the customer through 127\.0\.0\.1: Clerk: Failed to sign in: Frontend API rejected the origin/);
  assert.ok(blocked.error.passed.some(line => line.includes('observed the signed-out homepage')), 'the signed-out tunnel check still passed');
  assert.ok(!blocked.error.passed.some(line => line.includes('customer opened')), 'no signed-in check is reported as passed');
  assert.ok(blocked.lines.some(line => line.startsWith('BLOCKED: signed-in check')));
});

test('tunnel DNS fallback accepts the expected HTTPS endpoint and only public IPv4 answers', async () => {
  const url = 'https://fixture-host.trycloudflare.com';
  const descriptor = { url, sha: SHA, runId: RUN };
  assert.equal(tunnelHostname(publishedTunnelUrl(descriptor, { sha: SHA, runId: RUN })), 'fixture-host.trycloudflare.com');
  assert.throws(() => publishedTunnelUrl(descriptor, { sha: SHA, runId: 'other' }), /invalid for this commit and run/);
  assert.throws(() => publishedTunnelUrl({ ...descriptor, token: TOKEN }, { sha: SHA, runId: RUN }), /invalid/);
  for (const invalid of ['http://fixture-host.trycloudflare.com', 'https://fixture-host.trycloudflare.com.evil.test',
    'https://fixture-host.trycloudflare.com:8443', 'https://user@fixture-host.trycloudflare.com']) {
    assert.throws(() => tunnelHostname(invalid), /Expected an HTTPS Cloudflare Quick Tunnel hostname/);
  }

  const dnsReply = async target => {
    assert.equal(target.origin, 'https://dns.google');
    assert.equal(target.searchParams.get('name'), 'fixture-host.trycloudflare.com');
    assert.equal(target.searchParams.get('type'), 'A');
    return Response.json({ Status: 0, Answer: [
      { type: 1, data: '127.0.0.1' }, { type: 1, data: '169.254.169.254' },
      { type: 5, data: 'target.trycloudflare.com.' }, { type: 1, data: '104.16.230.132' },
      { type: 1, data: '104.16.230.132' },
    ] });
  };
  assert.deepEqual(await publicAddresses(tunnelHostname(url), dnsReply), ['104.16.230.132']);
  await assert.rejects(publicAddresses(tunnelHostname(url), async () => Response.json({ Status: 3 })), /no usable IPv4 addresses/);
});

// The live Planner's browser side (planner-pilot). -----------------------------

test('a fixture from the app runner that could inject into GITHUB_ENV or another host is refused before any ticket', { timeout: 60_000 }, async () => {
  assert.deepEqual(Object.keys(validateFixture({ repairId: 'r1', marker: 'm1', brand: 'B', model: 'M', frontendApi: 'x.clerk.accounts.dev', testingToken: 'tok-12345678', extra: 'dropped' })).sort(), ['brand', 'frontendApi', 'marker', 'model', 'repairId', 'testingToken']);
  for (const fixture of [
    { testingToken: 'tok-12345678\nNODE_OPTIONS=--require=/tmp/x' },
    { frontendApi: 'evil.example.test' },
    { frontendApi: 'x.clerk.accounts.dev\nPATH=/tmp' },
    { repairId: '../../etc/passwd' },
    { model: 'Model `rm`' },
  ]) {
    const stack = await startStack({ fixture });
    const sessionsDir = tempDir();
    removeSessions(sessionsDir);
    try {
      await assert.rejects(
        establishSessions({ url: stack.url, token: TOKEN, sessionsDir, launch: () => chromium.launch(), ...fixtureOptions }),
        error => error instanceof SessionError && /invalid fixture/.test(error.message),
        JSON.stringify(fixture),
      );
      assert.equal(stack.setup.tickets, 0, 'no sign-in ticket is requested');
      assert.ok(!existsSync(sessionsDir), 'no session state is created');
    } finally { stack.stop(); }
  }
});

test('preflight: customer and technician contexts are signed in, a fresh context is signed out; a wrong or missing role fails', { timeout: 240_000 }, async () => {
  const stack = await startStack();
  const sessionsDir = tempDir();
  const secrets = [];
  try {
    const { fixture } = await establishSessions({ url: stack.url, token: TOKEN, sessionsDir, launch: () => chromium.launch(), ...fixtureOptions, onSecret: secret => secrets.push(secret) });
    assert.deepEqual(secrets, ['testing-token-dummy-0001', 'ticket-customer-1', 'ticket-technician-2'], 'every short-lived credential is offered for masking');
    assert.ok(sessionSecrets(sessionsDir).includes(TOKEN), 'session values include the host-scoped run token cookie');
    const lines = [];
    const passed = await preflightRoles({ root, url: stack.url, token: TOKEN, sessionsDir, fixture, log: line => lines.push(line) });
    assert.deepEqual(passed, ['customer context is signed in', 'technician context is signed in', 'signed-out context is sent to sign in']);
    assert.ok(!lines.join('\n').includes(TOKEN));
    // Swapped state: the "technician" project holds the customer session. /technician renders
    // Access denied at the same URL, so the URL alone would not catch it.
    copyFileSync(path.join(sessionsDir, 'customer.json'), path.join(sessionsDir, 'technician.json'));
    await assert.rejects(preflightRoles({ root, url: stack.url, token: TOKEN, sessionsDir, fixture }), /^Error: The technician context could not open \/technician\.$/);
    rmSync(path.join(sessionsDir, 'customer.json'));
    await assert.rejects(preflightRoles({ root, url: stack.url, token: TOKEN, sessionsDir, fixture }), { message: 'Playwright MCP failed during planner_setup_page.' });
  } finally { stack.stop(); removeSessions(sessionsDir); }
});

function establishCommand(env) {
  const temp = mkdtempSync(path.join(tmpdir(), 'planner-establish-'));
  const files = { GITHUB_ENV: path.join(temp, 'env'), GITHUB_STEP_SUMMARY: path.join(temp, 'summary'), PLANNER_FIXTURE_FILE: path.join(temp, 'fixture.json') };
  writeFileSync(files.GITHUB_ENV, '');
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(here, 'planner-sessions.mjs'), 'establish'], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...files, ...env } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', d => { stdout += d; }); child.stderr.on('data', d => { stderr += d; });
    child.on('close', status => resolve({ status, stdout, stderr, githubEnv: readFileSync(files.GITHUB_ENV, 'utf8'), fixtureWritten: existsSync(files.PLANNER_FIXTURE_FILE) }));
  });
}

test('establish command: a refused sign-in or a missing endpoint blocks, exports nothing and leaves no state', { timeout: 120_000 }, async () => {
  const stack = await startStack();
  try {
    const sessionsDir = tempDir();
    const refused = await establishCommand({ PLANNER_ENDPOINT_URL: stack.url, PLANNER_ENDPOINT_TOKEN: 'w'.repeat(64), PLANNER_SESSIONS_DIR: sessionsDir });
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /::error::Disposable sign-in BLOCKED: The setup side answered GET \/fixture with HTTP 401\./);
    assert.ok(!refused.stdout.includes('w'.repeat(64)), 'the token is not printed');
    assert.equal(refused.githubEnv, '');
    assert.ok(!refused.fixtureWritten);
    assert.ok(!existsSync(sessionsDir));
    assert.equal(stack.setup.tickets, 0);

    const unavailable = await establishCommand({ PLANNER_ENDPOINT_URL: `http://127.0.0.1:${await freePort()}`, PLANNER_ENDPOINT_TOKEN: TOKEN, PLANNER_SESSIONS_DIR: tempDir() });
    assert.equal(unavailable.status, 1);
    assert.match(unavailable.stdout, /Disposable sign-in BLOCKED/);
    assert.equal(unavailable.githubEnv, '');

    const unverified = await establishCommand({ PLANNER_SESSIONS_DIR: tempDir() });
    assert.equal(unverified.status, 1);
    assert.match(unverified.stdout, /Verify the endpoint first/);
  } finally { stack.stop(); }
});

test('pilot rehearsal (local): gate, verified endpoint, both roles and signed-out, credential scan, cleanup', { timeout: 300_000 }, async () => {
  const green = { stats: { expected: 4, unexpected: 0, flaky: 0, skipped: 0 }, errors: [] };
  const checks = { baseline: 'success', regression: 'success', outcome: 'success', report: green, sha: SHA };
  // Failed regression and stale head are blocked; passing checks at the current head may request approval.
  assert.equal(gateDecision({ ...checks, regression: 'failure', outcome: 'failure', currentSha: SHA }).eligible, false);
  assert.equal(gateDecision({ ...checks, currentSha: 'f'.repeat(40) }).eligible, false);
  assert.equal(gateDecision({ ...checks, currentSha: SHA }).eligible, true);

  const stack = await startStack();
  const sessionsDir = tempDir();
  const descriptor = { url: stack.url, sha: SHA, runId: RUN };
  const manifest = { sha: SHA, files: [] };
  try {
    await verifyEndpoint({ url: stack.url, token: TOKEN, sha: SHA, runId: RUN, allowLoopback: true });
    await assert.rejects(verifyEndpoint({ url: `http://127.0.0.1:${await freePort()}`, token: TOKEN, sha: SHA, runId: RUN, allowLoopback: true }), /endpoint is unavailable/);
    const { fixture } = await establishSessions({ url: stack.url, token: TOKEN, sessionsDir, launch: () => chromium.launch(), ...fixtureOptions });
    assert.equal((await preflightRoles({ root, url: stack.url, token: TOKEN, sessionsDir, fixture })).length, 3);
    // A plan quoting any session value is refused; a clean plan is not.
    const values = sessionSecrets(sessionsDir);
    assert.ok(values.length >= 2);
    for (const value of values) assert.equal(credentialLeak(`seen ${value}`, values), true);
    assert.equal(credentialLeak('A clean plan.', values), false);
    assert.match(fixtureContext(fixture), new RegExp(`ID \`${REPAIR_ID}\``));
  } finally { removeSessions(sessionsDir); }
  try {
    assert.ok(!existsSync(sessionsDir), 'session state is removed');
    await releaseApp({ descriptor, manifest, sha: SHA, runId: RUN, token: TOKEN, allowLoopback: true });
    assert.equal(await stopsServing({ url: stack.url, timeoutMs: 20_000 }), 'ECONNREFUSED');
    await assert.rejects(verifyEndpoint({ url: stack.url, token: TOKEN, sha: SHA, runId: RUN, allowLoopback: true }), /endpoint is unavailable/, 'post-run verification fails once the app is released');
  } finally { stack.stop(); }
});

// The workflow's shape. -------------------------------------------------------

let YAML;
try { YAML = (await import('yaml')).default; } catch { /* transitive dev dependency */ }

test('signed-in workflow: no repo secrets, Clerk secret stays on the app runner, cleanup always runs', { skip: !YAML && 'yaml package unavailable' }, () => {
  const text = readFileSync(path.join(root, '.github/workflows/planner-signed-in-fixture.yml'), 'utf8');
  const workflow = YAML.parse(text);
  const code = text.replace(/^\s*#.*$/gm, '');
  const { jobs } = workflow;
  assert.deepEqual(Object.keys(workflow.on).sort(), ['pull_request', 'workflow_dispatch']);
  assert.match(jobs.prepare.if, /fix\/planner-disposable-sign-ins/);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.doesNotMatch(code, /secrets\.|JIRA|ANTHROPIC|claude-code-action|id-token|PLAYWRIGHT_PLANNER_ENABLED|playwright-planner\.yml|jira-claude/i);
  // The Clerk provisioning action runs only on the app runner, after the gateway and tunnel exist.
  assert.doesNotMatch(JSON.stringify(jobs.browser), /temporary-clerk-app|E2E_CLERK|CLERK_SECRET/);
  const names = jobs.app.steps.map(step => step.name ?? '');
  const at = fragment => names.findIndex(name => name.includes(fragment));
  assert.ok(at('Start the run-scoped gateway') > -1 && at('Start the run-scoped gateway') < at('Provision temporary Clerk'));
  assert.ok(at('Open the tunnel') > -1 && at('Open the tunnel') < at('Provision temporary Clerk'));
  assert.ok(at('Provision temporary Clerk') < at('Start the app, emulator'));
  assert.equal(jobs.app.steps[at('Open the tunnel')].uses, './.github/actions/open-planner-tunnel');
  assert.match(JSON.stringify(jobs.app.steps[at('Start the app, emulator')]), /tunnel-setup\.config\.ts/);
  // Token and descriptor hygiene, as in the signed-out workflow.
  assert.match(code, /grep -rqF -- "\$RUN_TOKEN"/);
  const uploads = jobs.app.steps.filter(step => step.uses?.startsWith('actions/upload-artifact'));
  assert.equal(uploads.length, 1);
  assert.doesNotMatch(uploads[0].with.path, /private|descriptor|setup/);
  assert.equal(jobs.app.steps.filter(step => step.run?.includes('planner-endpoint.mjs gateway')).length, 1);
  // Cleanup always runs, deletes users before stopping anything, and fails if deletion failed.
  const cleanup = jobs.app.steps.find(step => step.name?.startsWith('Delete disposable users'));
  assert.equal(cleanup.if, '${{ always() }}');
  assert.match(cleanup.run, /touch "\$DONE_FILE"[\s\S]*kill -0 "\$pid"[\s\S]*pkill -f cloudflared/);
  const setup = jobs.app.steps[at('Start the app, emulator')];
  assert.match(setup.run, /npm exec.*\|\| status=\$\?[\s\S]*mv .*setup\.status\.tmp.*setup\.status/);
  assert.match(cleanup.run, /setup_status=.*setup\.status[\s\S]*\[ "\$setup_status" != 0 \][\s\S]*status=1/);
  assert.doesNotMatch(code, /tail[^\n]*setup\.log/);
  assert.match(jobs.browser.steps.find(step => step.env?.SIGNED_IN).run, /2> "\$RUNNER_TEMP\/planner-browser\.stderr"/);
  assert.match(JSON.stringify(jobs.app.steps), /HOLD_MINUTES=13/);
  // The browser runner removes session state, always, and releases the app after an interruption.
  assert.equal(jobs.browser.steps.find(step => step.name === 'Remove session state').if, '${{ always() }}');
  const release = jobs.browser.steps.find(step => step.name?.startsWith('Release the app runner'));
  assert.equal(release.if, '${{ failure() || cancelled() }}');
  assert.match(jobs.browser.steps.at(-1).run, /planner-tunnel-dns\.mjs clear/);
  assert.equal(jobs.browser.steps.at(-1).if, '${{ always() }}');
  const resolveHost = jobs.browser.steps.findIndex(step => step.run?.includes('planner-tunnel-dns.mjs configure-artifact'));
  assert.ok(resolveHost > jobs.browser.steps.findIndex(step => step.name?.startsWith('Wait for the app runner')));
  assert.ok(resolveHost < jobs.browser.steps.findIndex(step => step.env?.SIGNED_IN));
  assert.match(cleanup.run, /planner-tunnel-dns\.mjs clear/);
  assert.equal(jobs.browser.steps.find(step => step.run?.includes('planner-cross-runner.mjs browser')).env.SIGNED_IN, 'true');
  assert.deepEqual(jobs.browser.permissions, { contents: 'read', actions: 'read' });
  for (const name of ['prepare', 'app', 'browser', 'result']) assert.ok(jobs[name]['timeout-minutes'] <= 35, name);
  assert.match(jobs.result.steps[0].run, /test "\$APP" = "success"[\s\S]*test "\$BROWSER" = "success"/);
});

test('the signed-in tunnel action adds the DNS fallback and preserves connector diagnostics', { skip: !YAML && 'yaml package unavailable' }, () => {
  const action = YAML.parse(readFileSync(path.join(root, '.github/actions/open-planner-tunnel/action.yml'), 'utf8'));
  const original = YAML.parse(readFileSync(path.join(root, '.github/workflows/planner-tunnel-fixture.yml'), 'utf8')).jobs.app.steps;
  const index = original.findIndex(step => step.id === 'tunnel');
  assert.match(action.runs.steps[0].run, /\[ "\$curl_exit" = 6 \][\s\S]*next_dns_check=\$\(\(SECONDS \+ 15\)\)[\s\S]*planner-tunnel-dns\.mjs configure "\$url"/);
  assert.equal(action.runs.steps[1].run, original[index + 1].run);
});
