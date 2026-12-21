import http from 'node:http';

// Test-only stand-in for the generated app. Known page state, test-only auth,
// and an /env page so tests can prove which credentials reached the app.
const port = Number(process.env.PORT);
const html = body => `<!doctype html><title>Fixture</title><nav aria-label="Primary"><a href="/">Home</a></nav><main>${body}</main>`;

// Role sessions for the signed-in checks. A "ticket" mimics Clerk's single-use
// sign-in ticket: /fixture-signin?role=customer&ticket=<ticket> consumes it and
// sets a role cookie. Only fixture data: one repair owned by the customer.
const repair = { id: process.env.FIXTURE_REPAIR_ID ?? 'a'.repeat(40), brand: 'Tunnel Fixture', model: `Model ${process.env.FIXTURE_MARKER ?? 'm0'}` };
const usedTickets = new Set();
const roleOf = req => /(?:^|;\s*)fixture_role=(customer|technician)/.exec(req.headers.cookie ?? '')?.[1];

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://fixture');
  const send = (status, body, type = 'text/html', headers = {}) => { res.writeHead(status, { 'content-type': type, ...headers }); res.end(body); };
  const toSignIn = () => send(302, '', 'text/plain', { location: `/sign-in?redirect_url=${encodeURIComponent(url.pathname)}` });
  if (url.pathname === '/env') return send(200, JSON.stringify(process.env), 'application/json');
  if (url.pathname === '/cookies') return send(200, JSON.stringify({ cookie: req.headers.cookie ?? '', token: req.headers['x-planner-token'] ?? null }), 'application/json');
  if (url.pathname === '/sign-in') return send(200, html('<h1>Sign in</h1>'));

  // Fixture sign-in by ticket (single use), as the browser runner would do with Clerk.
  if (url.pathname === '/fixture-signin') {
    const role = url.searchParams.get('role');
    const ticket = url.searchParams.get('ticket') ?? '';
    if (!['customer', 'technician'].includes(role) || !ticket.startsWith(`ticket-${role}-`) || usedTickets.has(ticket)) return send(403, html('<h1>Bad ticket</h1>'));
    usedTickets.add(ticket);
    return send(204, '', 'text/plain', { 'set-cookie': `fixture_role=${role}; Path=/; HttpOnly` });
  }

  // Test-only auth (earlier fixture): this link signs the visitor in as a fixture customer.
  if (url.pathname === '/customer' && url.searchParams.get('fixture-signin') === 'test-only') {
    return send(302, '', 'text/plain', { location: '/customer', 'set-cookie': 'fixture_session=test-only; Path=/; HttpOnly' });
  }
  if (url.pathname === '/customer' && /fixture_session=test-only/.test(req.headers.cookie ?? '')) {
    return send(200, html('<h1>Plan Ready</h1><p>FIXTURE-STATE-7731 for fixture-customer</p>'));
  }

  const role = roleOf(req);
  if (['/customer', '/technician', '/dashboard'].includes(url.pathname) || /^\/(customer|technician)\/repairs\//.test(url.pathname)) {
    if (!role) return toSignIn();
    if (url.pathname === '/dashboard') return send(302, '', 'text/plain', { location: `/${role}` });
    const wanted = url.pathname.split('/')[1];
    if (wanted !== role) return send(403, html('<h1>Access denied</h1><p>Your account does not have access to that page.</p>'));
    const match = /^\/(?:customer|technician)\/repairs\/([^/]+)$/.exec(url.pathname);
    if (!match) return send(200, html(`<h1>${role === 'customer' ? 'My repairs' : 'Repair queue'}</h1>`));
    if (match[1] !== repair.id) return send(404, html('<h1>Page not found</h1>'));
    return send(200, html(`<h1>${repair.brand} ${repair.model}</h1><dl><dt>Status</dt><dd>Submitted</dd></dl>${role === 'technician' ? '<button>Start review</button>' : ''}`));
  }
  const heading = process.env.FIXTURE_SIGNED_IN === 'true' ? 'Diagnosed first. Approved by you. Fixed properly.' : 'Fix District fixture home';
  return send(200, html(`<h1>${heading}</h1>`));
}).listen(port, '127.0.0.1');
