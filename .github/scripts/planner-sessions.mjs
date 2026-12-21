import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { SETUP_PREFIX, TOKEN_COOKIE, TOKEN_HEADER } from './planner-endpoint.mjs';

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
  url, token, sessionsDir, launch, prepare = clerkPrepare, signIn = clerkSignIn, requiredCookie, fetchImpl = fetch, log = () => {},
}) {
  const origin = new URL(url);
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  const call = options => setupCall({ url, token, fetchImpl, ...options });
  const fixture = await call({ pathname: '/fixture' });
  const secrets = [token, fixture.testingToken];
  const browser = await launch();
  try {
    for (const role of ROLES) {
      const { ticket } = await call({ pathname: '/ticket', method: 'POST', body: { role } });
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
