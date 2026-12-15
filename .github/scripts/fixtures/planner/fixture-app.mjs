import http from 'node:http';

// Test-only stand-in for the generated app. Known page state, test-only auth,
// and an /env page so tests can prove which credentials reached the app.
const port = Number(process.env.PORT);
const html = body => `<!doctype html><title>Fixture</title><nav aria-label="Primary"><a href="/">Home</a></nav><main>${body}</main>`;

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://fixture');
  const send = (status, body, type = 'text/html', headers = {}) => { res.writeHead(status, { 'content-type': type, ...headers }); res.end(body); };
  if (url.pathname === '/env') return send(200, JSON.stringify(process.env), 'application/json');
  if (url.pathname === '/cookies') return send(200, JSON.stringify({ cookie: req.headers.cookie ?? '', token: req.headers['x-planner-token'] ?? null }), 'application/json');
  // Test-only auth: this link signs the visitor in as a fixture customer.
  if (url.pathname === '/customer' && url.searchParams.get('fixture-signin') === 'test-only') {
    return send(302, '', 'text/plain', { location: '/customer', 'set-cookie': 'fixture_session=test-only; Path=/; HttpOnly' });
  }
  if (url.pathname === '/customer') {
    return /fixture_session=test-only/.test(req.headers.cookie ?? '')
      ? send(200, html('<h1>Plan Ready</h1><p>FIXTURE-STATE-7731 for fixture-customer</p>'))
      : send(200, html('<h1>Signed out</h1>'));
  }
  return send(200, html('<h1>Fix District fixture home</h1>'));
}).listen(port, '127.0.0.1');
