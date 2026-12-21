import { mcpClient } from './planner-mcp-client.mjs';

// Drives the trusted Playwright MCP server through the signed-in fixture
// checks. Each role is its own Playwright project, so its own browser context
// (with the session established for the tunnel hostname); the signed-out check
// uses the default project, a fresh context with no session.

const SEEDS = {
  customer: 'e2e/planner/remote-seeds/seed.customer.spec.ts',
  technician: 'e2e/planner/remote-seeds/seed.technician.spec.ts',
  chromium: 'e2e/planner/remote-seeds/seed.spec.ts',
};

const pageUrl = text => /Page URL: (\S+)/.exec(text)?.[1] ?? '';

function rolesClient({ root, url, token, sessionsDir, fixture }) {
  const mcp = mcpClient({
    root,
    env: {
      ...process.env, RUN_TOKEN: '', PLANNER_ENDPOINT_URL: url, PLANNER_ENDPOINT_TOKEN: token, PLANNER_SESSIONS_DIR: sessionsDir,
      CLERK_FAPI: fixture.frontendApi ?? '', CLERK_TESTING_TOKEN: fixture.testingToken ?? '',
    },
  });
  async function browserTool(name, args) {
    try {
      return await mcp.tool(name, args);
    } catch {
      // MCP errors can contain authenticated URLs or raw browser diagnostics.
      throw new Error('Playwright MCP failed during ' + name + '.');
    }
  }
  return { mcp, browserTool };
}

/**
 * Before the live Planner starts: each Playwright project the Planner may use
 * opens in its own context through the trusted seeds, as the right role, and a
 * signed-out visitor is sent to sign in. It needs no feature-specific page, so
 * it holds for any story.
 */
export async function preflightRoles({ root, url, token, sessionsDir, fixture, log = () => {} }) {
  const passed = [];
  const pass = name => { passed.push(name); log(`ok: ${name}`); };
  const { mcp, browserTool } = rolesClient({ root, url, token, sessionsDir, fixture });
  const landedOn = text => { const landed = pageUrl(text); return landed ? new URL(landed).pathname : ''; };
  try {
    try { await mcp.start(); } catch { throw new Error('Could not start the Planner Playwright MCP server.'); }
    for (const role of ['customer', 'technician']) {
      const page = await browserTool('planner_setup_page', { project: role, seedFile: SEEDS[role] });
      if (landedOn(page) !== `/${role}` || /heading "Access denied"/.test(page)) throw new Error(`The ${role} context could not open /${role}.`);
      // The app sends each signed-in user from /dashboard to their own role's home.
      await browserTool('browser_navigate', { url: new URL('/dashboard', url).href });
      const home = landedOn(await browserTool('browser_snapshot'));
      if (home !== `/${role}`) throw new Error(`The ${role} context is signed in as another role (/dashboard led to ${home || 'an unknown page'}).`);
      pass(`${role} context is signed in`);
    }
    await browserTool('planner_setup_page', { project: 'chromium', seedFile: SEEDS.chromium });
    await browserTool('browser_navigate', { url: new URL('/customer', url).href });
    const landed = landedOn(await browserTool('browser_snapshot'));
    if (!landed.startsWith('/sign-in')) throw new Error(`The signed-out context was not sent to sign in (landed on ${landed || 'an unknown page'}).`);
    pass('signed-out context is sent to sign in');
  } finally {
    mcp.stop();
  }
  return passed;
}

export async function runSignedInCheck({ root, url, token, sessionsDir, fixture, log = () => {} }) {
  const { repairId, marker, brand, model } = fixture;
  const passed = [];
  const pass = name => { passed.push(name); log(`ok: ${name}`); };
  const must = (condition, message) => { if (!condition) throw new Error(message); };
  const { mcp, browserTool } = rolesClient({ root, url, token, sessionsDir, fixture });
  const open = async pathname => {
    await browserTool('browser_navigate', { url: new URL(pathname, url).href });
    return browserTool('browser_snapshot');
  };
  try {
    try {
      await mcp.start();
    } catch {
      throw new Error('Could not start the signed-in Playwright MCP server.');
    }

    // Customer: opens their own seeded repair, is denied the technician view.
    await browserTool('planner_setup_page', { project: 'customer', seedFile: SEEDS.customer });
    const own = await open(`/customer/repairs/${repairId}`);
    must(own.includes(`${brand} ${model}`) && own.includes(marker), 'The customer could not open their seeded repair.');
    pass('customer opened their seeded repair');
    const denied = await open(`/technician/repairs/${repairId}`);
    must(/heading "Access denied"/.test(denied) && !/Start review/.test(denied), 'The customer was not denied the technician view.');
    pass('customer was denied the technician view');

    // Technician: a separate context opens the same repair in the technician view.
    await browserTool('planner_setup_page', { project: 'technician', seedFile: SEEDS.technician });
    const technician = await open(`/technician/repairs/${repairId}`);
    must(technician.includes(`${brand} ${model}`) && technician.includes(marker) && !/Access denied/.test(technician), 'The technician could not open the repair in the technician view.');
    pass('technician opened the same repair in the technician view');

    // Fresh signed-out context: protected pages require sign-in.
    await browserTool('planner_setup_page', { project: 'chromium', seedFile: SEEDS.chromium });
    for (const pathname of ['/customer', '/technician', `/customer/repairs/${repairId}`]) {
      await browserTool('browser_navigate', { url: new URL(pathname, url).href });
      const landed = pageUrl(await browserTool('browser_snapshot'));
      must(new URL(landed || 'http://none/').pathname.startsWith('/sign-in'), `A signed-out visitor was not sent to sign in from ${pathname} (landed on ${landed ? new URL(landed).pathname : 'an unknown page'}).`);
    }
    pass('signed-out context was sent to sign in from every protected page');
  } finally {
    mcp.stop();
  }
  return passed;
}
