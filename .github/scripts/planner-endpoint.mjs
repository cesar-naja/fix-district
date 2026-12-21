import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// The run-scoped endpoint between the isolated generated app and the Planner.
//
// App side (no credentials): a gateway in front of the app. It is the ONLY
// listener the tunnel exposes. It answers one reserved path, the identity
// (tested commit + run), and forwards everything else to the app on loopback
// after checking the run token. Nothing else crosses: the Planner sends HTTP
// requests from a browser; the app sends back responses, the tested SHA and a
// list of test file paths.
//
// Planner side (trusted code only): `verify` proves the endpoint is reachable,
// is the expected run and the expected commit, and is on an allowed host,
// before and after Claude runs.
// ---------------------------------------------------------------------------

export const IDENTITY_PATH = '/__planner/identity';
export const SHUTDOWN_PATH = '/__planner/shutdown';
export const SETUP_PREFIX = '/__planner/setup';
export const TOKEN_HEADER = 'x-planner-token';
export const TOKEN_COOKIE = 'planner_token';
export const SERVICE = 'planner-endpoint';

const sha40 = value => { if (!/^[0-9a-f]{40}$/.test(value ?? '')) throw new Error('HEAD_SHA must be a full commit SHA.'); return value; };

function tokenFrom(req) {
  const header = req.headers[TOKEN_HEADER];
  if (typeof header === 'string' && header) return header;
  const cookie = /(?:^|;\s*)planner_token=([^;]+)/.exec(req.headers.cookie ?? '');
  return cookie?.[1] ?? '';
}

export function tokenMatches(given, expected) {
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(expected ?? '');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

// Cookies the gateway owns are removed before the app sees the request.
function forwardedHeaders(headers) {
  const out = { ...headers };
  delete out[TOKEN_HEADER];
  delete out['x-forwarded-for'];
  const cookies = (out.cookie ?? '').split(/;\s*/).filter(part => part && !part.startsWith(`${TOKEN_COOKIE}=`)).join('; ');
  if (cookies) out.cookie = cookies; else delete out.cookie;
  return out;
}

export function createGateway({ upstreamPort, token, sha, runId, upstreamHost = '127.0.0.1', onShutdown = () => {}, setupPort }) {
  if (!token || token.length < 32) throw new Error('The gateway needs a run token of at least 32 characters.');
  sha40(sha);
  const server = http.createServer((req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (!tokenMatches(tokenFrom(req), token)) return reply(401, { error: 'unauthorized' });
    const { pathname } = new URL(req.url, 'http://gateway');
    if (pathname === IDENTITY_PATH) return reply(200, { service: SERVICE, sha, runId });
    if (pathname === SHUTDOWN_PATH && req.method === 'POST') { reply(200, { ok: true }); setImmediate(onShutdown); return; }
    // The optional setup side (disposable sign-ins) is a second loopback server,
    // reachable only here, with the run token, under /__planner/setup/.
    const isSetup = setupPort && pathname.startsWith(`${SETUP_PREFIX}/`);
    if (pathname.startsWith('/__planner/') && !isSetup) return reply(404, { error: 'not found' });
    if (!['GET', 'HEAD', 'POST'].includes(req.method)) return reply(405, { error: 'method not allowed' });
    const target = isSetup ? { port: setupPort, path: req.url.slice(SETUP_PREFIX.length) } : { port: upstreamPort, path: req.url };
    const upstream = http.request({ host: upstreamHost, port: target.port, method: req.method, path: target.path, headers: forwardedHeaders(req.headers) }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) reply(502, { error: 'app unavailable' }); else res.destroy(); });
    req.pipe(upstream);
  });
  // Next.js build-mode pages need no WebSocket; none is exposed.
  server.on('upgrade', (req, socket) => socket.destroy());
  return server;
}

// ---------------------------------------------------------------------------
// Planner-side verification.
// ---------------------------------------------------------------------------

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function hostAllowed(host, allowedHosts) {
  return allowedHosts.some(entry => (entry.startsWith('*.') ? host.endsWith(entry.slice(1)) && host.length > entry.length - 1 : host === entry));
}

// Throws unless the endpoint is the expected run at exactly the tested commit.
export async function verifyEndpoint({ url, token, sha, runId, allowedHosts = [], allowLoopback = false, fetchImpl = fetch, timeoutMs = 10_000 }) {
  sha40(sha);
  let target;
  try { target = new URL(url); } catch { throw new Error('The Planner endpoint URL is missing or invalid.'); }
  const loopback = LOOPBACK.has(target.hostname);
  if (loopback ? !allowLoopback : target.protocol !== 'https:') throw new Error(`The Planner endpoint ${target.host} must be an https tunnel host.`);
  if (!loopback && !hostAllowed(target.hostname, allowedHosts)) throw new Error(`The Planner endpoint host ${target.hostname} is not in the allowed tunnel hosts.`);
  if (!token) throw new Error('The Planner endpoint has no run token.');
  let identity;
  try {
    const response = await fetchImpl(new URL(IDENTITY_PATH, target), { headers: { [TOKEN_HEADER]: token }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    identity = await response.json();
  } catch (error) {
    throw new Error(`The Planner endpoint is unavailable (${error.cause?.code ?? error.message}).`);
  }
  if (identity?.service !== SERVICE) throw new Error('The Planner endpoint did not identify as a planner endpoint.');
  if (identity.runId !== runId) throw new Error(`The Planner endpoint belongs to run ${identity.runId}, not ${runId}.`);
  if (identity.sha !== sha) throw new Error(`The Planner endpoint serves commit ${identity.sha}, not the tested commit ${sha}.`);
  return identity;
}

// ---------------------------------------------------------------------------
// App environment: built from an allowlist, so no credential can be inherited
// from the job that launches the app. Used by the isolated app job, and by the
// integration test with dummy markers.
// ---------------------------------------------------------------------------

export const APP_ENV_ALLOWLIST = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'USERPROFILE', 'CI', 'NODE_ENV'];
export const FORBIDDEN_APP_ENV = [/ANTHROPIC/i, /CLAUDE/i, /JIRA/i, /^GH_TOKEN$/, /^GITHUB_TOKEN$/, /^ACTIONS_/, /^PLANNER_ENDPOINT/];

export function appEnv(source, extra = {}) {
  const env = {};
  for (const name of APP_ENV_ALLOWLIST) if (source[name] !== undefined) env[name] = source[name];
  return { ...env, ...extra };
}

export function envLeaks(env, markers = []) {
  return Object.entries(env).filter(([name, value]) => FORBIDDEN_APP_ENV.some(pattern => pattern.test(name)) || markers.some(marker => marker && String(value).includes(marker))).map(([name]) => name);
}

// ---------------------------------------------------------------------------
// Workflow commands
// ---------------------------------------------------------------------------

async function plannerPost(pathname) {
  const descriptor = readJson(process.env.ENDPOINT_FILE);
  if (!descriptor) return;
  await fetch(new URL(pathname, descriptor.url), { method: 'POST', headers: { [TOKEN_HEADER]: descriptor.token ?? process.env.RUN_TOKEN ?? '' }, redirect: 'error', signal: AbortSignal.timeout(10_000) }).catch(() => {});
}

// Planner job, always last: tell the app job it may finish. Best effort.
const shutdown = () => plannerPost(SHUTDOWN_PATH);

// App job: keep the job (and so the app) alive until the Planner is done.
async function hold() {
  const deadline = Date.now() + Number(process.env.HOLD_MINUTES ?? 40) * 60_000;
  while (!existsSync(process.env.DONE_FILE) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5_000));
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };
const allowedHostsFromEnv = () => (process.env.PLANNER_TUNNEL_HOSTS ?? '').split(',').map(host => host.trim()).filter(Boolean);

// App job: serve the gateway. Writes the private run descriptor for `publish`.
async function gateway() {
  const sha = sha40(process.env.HEAD_SHA);
  // A workflow may supply the run token (RUN_TOKEN) so it never has to travel in an artifact.
  const token = process.env.RUN_TOKEN || randomBytes(32).toString('hex');
  const setupPort = process.env.SETUP_PORT ? Number(process.env.SETUP_PORT) : undefined;
  const server = createGateway({ upstreamPort: Number(process.env.APP_PORT), setupPort, token, sha, runId: process.env.RUN_ID, onShutdown: () => { writeFileSync(process.env.DONE_FILE, 'done'); server.close(); process.exit(0); } });
  await new Promise(resolve => server.listen(Number(process.env.GATEWAY_PORT), '127.0.0.1', resolve));
  mkdirSync(path.dirname(process.env.DESCRIPTOR_FILE), { recursive: true });
  writeFileSync(process.env.DESCRIPTOR_FILE, JSON.stringify({ token, sha, runId: process.env.RUN_ID, port: Number(process.env.GATEWAY_PORT) }));
  console.log(`Planner gateway for ${sha} listening on 127.0.0.1:${process.env.GATEWAY_PORT}.`);
}

// The repository has no tunnel between two GitHub-hosted runners (they accept
// no inbound connections). Until an operator adds one, this fails closed.
function tunnel() {
  console.error('No run-scoped tunnel is configured, so the isolated app cannot be reached from the Planner job. See .github/JIRA-CLAUDE.md "Planner isolation". The live Planner stays disabled.');
  process.exitCode = 1;
}

// App job, after a tunnel exists: publish the descriptor for the Planner job.
function publish() {
  const descriptor = readJson(process.env.DESCRIPTOR_FILE);
  if (!descriptor || !process.env.PLANNER_ENDPOINT_URL) throw new Error('The gateway descriptor or the tunnel URL is missing.');
  writeFileSync(process.env.ENDPOINT_FILE, JSON.stringify({ url: process.env.PLANNER_ENDPOINT_URL, ...(process.env.RUN_TOKEN ? {} : { token: descriptor.token }), sha: descriptor.sha, runId: descriptor.runId }));
}

// App job: the test files that exist at the tested commit, for plan validation.
function manifest() {
  const sha = sha40(process.env.HEAD_SHA);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (head !== sha) throw new Error(`The app checkout is at ${head}, not the tested commit ${sha}.`);
  const files = execFileSync('git', ['ls-files', 'e2e/tests', 'tests'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  writeFileSync(process.env.MANIFEST_FILE, JSON.stringify({ sha, files }));
}

// Planner job: `PHASE` is `pre` (before Claude) or `post` (after Claude).
async function verify() {
  const sha = sha40(process.env.HEAD_SHA);
  const dir = path.join(process.env.RUNNER_TEMP, 'planner-verify');
  mkdirSync(dir, { recursive: true });
  const phase = process.env.PHASE;
  const marker = path.join(dir, `verified-${phase}.json`);
  const descriptor = readJson(process.env.ENDPOINT_FILE);
  const token = descriptor?.token ?? process.env.RUN_TOKEN;
  try {
    if (!descriptor) throw new Error('The app job published no Planner endpoint.');
    if (descriptor.sha !== sha) throw new Error(`The app job published commit ${descriptor.sha}, not the tested commit ${sha}.`);
    const files = readJson(process.env.MANIFEST_FILE);
    if (files?.sha !== sha) throw new Error('The test file manifest is for a different commit.');
    await verifyEndpoint({ url: descriptor.url, token, sha, runId: process.env.RUN_ID, allowedHosts: allowedHostsFromEnv(), allowLoopback: process.env.PLANNER_ALLOW_LOOPBACK === 'true' });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  writeFileSync(marker, JSON.stringify({ sha, runId: process.env.RUN_ID }));
  if (phase === 'pre' && process.env.GITHUB_ENV) {
    console.log(`::add-mask::${token}`);
    appendFileSync(process.env.GITHUB_ENV, `PLANNER_ENDPOINT_URL=${descriptor.url}\nPLANNER_ENDPOINT_TOKEN=${token}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  if (command === 'gateway') await gateway();
  else if (command === 'tunnel') tunnel();
  else if (command === 'publish') publish();
  else if (command === 'manifest') manifest();
  else if (command === 'verify') await verify();
  else if (command === 'hold') await hold();
  else if (command === 'shutdown') await shutdown();
}
