import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SETUP_PREFIX, TOKEN_COOKIE, TOKEN_HEADER } from './planner-endpoint.mjs';
import { prepareNgrokBrowser } from './planner-ngrok.mjs';

// ---------------------------------------------------------------------------
// Browser runner: establish one disposable session per role against the REAL
// tunnel hostname, each in its own browser context.
//
// The Clerk secret key never reaches this runner. It receives, through the
// authenticated tunnel, a public fixture description, a Testing Token, and one
// single-use 60-second sign-in ticket per role. Session state is written only
// to a private directory on this runner (never an artifact, never printed) and
// is removed afterwards.
// ---------------------------------------------------------------------------

export const ROLES = ['customer', 'technician'];

// Removes anything credential-shaped from text that may be reported.
export function scrub(text, secrets = []) {
  let out = String(text)
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, '[jwt]')
    .replace(/([?&][\w.-]+)=[^&\s"')]+/g, '$1=[redacted]')
    .replace(/(sk|pk)_(test|live)_[A-Za-z0-9+/_=-]+/g, '[clerk-key]');
  for (const secret of secrets) if (secret && secret.length >= 8) out = out.split(secret).join('[redacted]');
  return out.slice(0, 600);
}

export class SessionError extends Error {
  constructor(message) { super(message); this.name = 'SessionError'; }
}

// The fixture comes from the app runner, which runs generated code. Its values
// reach GITHUB_ENV and the Planner prompt on the credentialed runner, so each
// one must match a narrow shape (no newlines, no other hosts).
const FIXTURE_SHAPE = {
  repairId: /^[A-Za-z0-9_-]{1,128}$/,
  marker: /^[A-Za-z0-9_-]{1,64}$/,
  brand: /^[A-Za-z0-9 ._-]{1,64}$/,
  model: /^[A-Za-z0-9 ._-]{1,64}$/,
  frontendApi: /^[a-z0-9-]+\.clerk\.accounts\.dev$/,
  testingToken: /^[A-Za-z0-9._~+/=-]{8,4096}$/,
};

export function validateFixture(fixture) {
  const bad = Object.entries(FIXTURE_SHAPE).filter(([name, shape]) => typeof fixture?.[name] !== 'string' || !shape.test(fixture[name])).map(([name]) => name);
  if (bad.length) throw new SessionError(`The setup side returned an invalid fixture (${bad.join(', ')}).`);
  return Object.fromEntries(Object.keys(FIXTURE_SHAPE).map(name => [name, fixture[name]]));
}

// Every cookie and storage value in the saved session files, for masking and
// for refusing to publish a plan that contains one.
export function sessionSecrets(sessionsDir) {
  if (!sessionsDir || !existsSync(sessionsDir)) return [];
  const values = [];
  for (const file of readdirSync(sessionsDir).filter(name => name.endsWith('.json'))) {
    let state;
    try { state = JSON.parse(readFileSync(path.join(sessionsDir, file), 'utf8')); } catch { continue; }
    for (const cookie of state.cookies ?? []) values.push(cookie.value);
    for (const origin of state.origins ?? []) for (const item of origin.localStorage ?? []) values.push(item.value);
  }
  return [...new Set(values.filter(value => typeof value === 'string' && value.length >= 8))];
}

async function setupCall({ url, token, pathname, method = 'GET', body, fetchImpl = fetch }) {
  const response = await fetchImpl(new URL(`${SETUP_PREFIX}${pathname}`, url), {
    method,
    headers: { [TOKEN_HEADER]: token, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new SessionError(`The setup side answered ${method} ${pathname} with HTTP ${response.status}.`);
  return response.json();
}

// Default sign-in: Clerk's own testing helpers. They sign in with a ticket in the
// page, so no secret key is needed here. Only reached when real Clerk is in play.
export async function clerkPrepare(context, fixture) {
  process.env.CLERK_FAPI = fixture.frontendApi;
  process.env.CLERK_TESTING_TOKEN = fixture.testingToken;
  const { setupClerkTestingToken } = await import('@clerk/testing/playwright');
  await setupClerkTestingToken({ context });
}

export async function clerkSignIn(page, ticket) {
  const { clerk } = await import('@clerk/testing/playwright');
  await clerk.loaded({ page });
  await clerk.signIn({ page, signInParams: { strategy: 'ticket', ticket } });
}

// Cookies for the tunnel host (the right origin), none for loopback hosts.
export function assertOriginCookies(state, hostname, required = /^__(session|client_uat)/) {
  const domain = cookie => cookie.domain.replace(/^\./, '');
  const loopback = ['localhost', '127.0.0.1'];
  if (!loopback.includes(hostname) && state.cookies.some(cookie => loopback.includes(domain(cookie)))) throw new SessionError('The session holds cookies for a loopback host, not the tunnel hostname.');
  if (!state.cookies.some(cookie => domain(cookie) === hostname && required.test(cookie.name))) {
    throw new SessionError(`Signing in set no session cookie for ${hostname}, so the browser would not be signed in on that origin.`);
  }
}

/**
 * Establishes `customer` and `technician` sessions. Throws a SessionError that
 * names the exact failure, with credentials scrubbed. Cleans up partial state.
 */
export async function establishSessions({
  url, token, sessionsDir, launch, prepare = clerkPrepare, signIn = clerkSignIn, requiredCookie, fetchImpl = fetch, log = () => {}, onSecret = () => {},
}) {
  const origin = new URL(url);
  const call = options => setupCall({ url, token, fetchImpl, ...options });
  const fixture = validateFixture(await call({ pathname: '/fixture' }));
  onSecret(fixture.testingToken);
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  const secrets = [token, fixture.testingToken];
  const browser = await launch();
  try {
    for (const role of ROLES) {
      const { ticket } = await call({ pathname: '/ticket', method: 'POST', body: { role } });
      if (typeof ticket !== 'string' || !ticket) throw new SessionError(`The setup side returned no ${role} sign-in ticket.`);
      onSecret(ticket);
      secrets.push(ticket);
      // A separate context per role, with the run token as a cookie for this host only.
      const context = await browser.newContext({
        baseURL: origin.origin,
        storageState: { cookies: [{ name: TOKEN_COOKIE, value: token, domain: origin.hostname, path: '/', expires: -1, httpOnly: true, secure: origin.protocol === 'https:', sameSite: 'Lax' }], origins: [] },
      });
      const page = await context.newPage();
      const notes = [];
      page.on('console', message => { if (message.type() === 'error') notes.push(`console: ${message.text()}`); });
      page.on('pageerror', error => notes.push(`pageerror: ${error.message}`));
      page.on('requestfailed', request => notes.push(`requestfailed: ${new URL(request.url()).host} ${request.failure()?.errorText ?? ''}`));
      try {
        await prepareNgrokBrowser(context, url);
        await prepare(context, fixture);
        await page.goto('/');
        await signIn(page, ticket);
        await page.goto('/dashboard');
        await page.waitForURL(new RegExp(`/${role}$`), { timeout: 30_000 });
        const state = await context.storageState();
        assertOriginCookies(state, origin.hostname, requiredCookie);
        const file = path.join(sessionsDir, `${role}.json`);
        await context.storageState({ path: file });
        chmodSync(file, 0o600);
        log(`ok: ${role} session established on ${origin.hostname}`);
      } catch (error) {
        const where = (() => { try { const now = new URL(page.url()); return `${now.host}${now.pathname}`; } catch { return 'unknown page'; } })();
        const detail = notes.slice(-4).map(note => scrub(note, secrets)).join(' | ');
        throw new SessionError(`Could not sign in the ${role} through ${origin.hostname}: ${scrub(error.message, secrets)} (page: ${where}${detail ? `; browser: ${detail}` : ''})`);
      } finally {
        await context.close();
      }
    }
  } catch (error) {
    removeSessions(sessionsDir);
    throw error;
  } finally {
    await browser.close();
  }
  return { fixture, sessionsDir };
}

export function removeSessions(sessionsDir) {
  rmSync(sessionsDir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Workflow command for the credentialed Planner job (the browser runner):
// sign in both disposable roles through the verified endpoint, mask every
// credential, hand the MCP server what it needs through GITHUB_ENV, and prove
// all three contexts (customer, technician, signed out) through MCP before
// Claude starts. On any failure the session state is removed.
// ---------------------------------------------------------------------------

const mask = value => console.log(`::add-mask::${value}`);

async function establish() {
  const url = process.env.PLANNER_ENDPOINT_URL;
  const token = process.env.PLANNER_ENDPOINT_TOKEN;
  const sessionsDir = process.env.PLANNER_SESSIONS_DIR;
  if (!url || !token || !sessionsDir) throw new SessionError('Verify the endpoint first: PLANNER_ENDPOINT_URL, PLANNER_ENDPOINT_TOKEN and PLANNER_SESSIONS_DIR are required.');
  const secrets = [token];
  try {
    const { chromium } = await import('playwright');
    const { fixture } = await establishSessions({ url, token, sessionsDir, launch: () => chromium.launch(), log: console.log, onSecret: secret => { secrets.push(secret); mask(secret); } });
    for (const value of sessionSecrets(sessionsDir)) mask(value);
    const { preflightRoles } = await import('./planner-signed-in.mjs');
    const here = path.dirname(fileURLToPath(import.meta.url));
    await preflightRoles({ root: path.resolve(here, '../..'), url, token, sessionsDir, fixture, log: console.log });
    appendFileSync(process.env.GITHUB_ENV, `CLERK_FAPI=${fixture.frontendApi}\nCLERK_TESTING_TOKEN=${fixture.testingToken}\n`);
    const { repairId, marker, brand, model } = fixture;
    writeFileSync(process.env.PLANNER_FIXTURE_FILE, JSON.stringify({ repairId, marker, brand, model }));
  } catch (error) {
    removeSessions(sessionsDir);
    throw new SessionError(scrub(error.message, secrets));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === 'establish') {
  try {
    await establish();
  } catch (error) {
    // The workflow sends stderr to a private file; this scrubbed line is the visible reason.
    console.log(`::error::Disposable sign-in BLOCKED: ${error.message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Disposable sign-in BLOCKED: ${error.message}\n`);
    process.exitCode = 1;
  }
}
