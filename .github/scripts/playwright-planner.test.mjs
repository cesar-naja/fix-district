import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  acceptanceCriteria, agentBody, allowedTools, captureTestEvidence, checkPlan, CI_EXCLUDED_TOOLS, ciAllowedTools, ciDisallowedTools, credentialLeak, fixtureContext,
  gateDecision, mcpConfig, planComment, planPath, plannerPrompt, REMOTE_SEEDS, remoteMcpConfig,
} from './playwright-planner.mjs';
import { ngrokHostname, prepareNgrokBrowser } from './planner-ngrok.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const script = path.join(here, 'playwright-planner.mjs');
const fixture = name => readFileSync(path.join(here, 'fixtures/planner', name), 'utf8').replaceAll('\r\n', '\n');
const SHA = '0123456789abcdef0123456789abcdef01234567';
const OPTIONS = { key: 'FD-1', sha: SHA, exists: file => existsSync(path.join(root, file)) };
const green = { stats: { expected: 12, unexpected: 0, flaky: 0, skipped: 0 }, errors: [] };

// Path 1: a failed baseline or regression blocks the Planner. -----------------

test('the Planner starts only when baseline and the isolated regression both passed', () => {
  assert.equal(gateDecision({ baseline: 'success', regression: 'success', outcome: 'success', report: green }).eligible, true);
  const blocked = [
    { baseline: 'failure', regression: 'skipped', outcome: undefined, report: undefined },
    { baseline: 'success', regression: 'failure', outcome: 'failure', report: { ...green, stats: { ...green.stats, unexpected: 1 } } },
    { baseline: 'success', regression: 'success', outcome: 'failure', report: green },
    { baseline: 'success', regression: 'cancelled', outcome: 'success', report: green },
    { baseline: 'success', regression: 'success', outcome: 'success', report: undefined },
    { baseline: 'success', regression: 'success', outcome: 'success', report: { stats: { expected: 0, unexpected: 0, flaky: 0, skipped: 3 }, errors: [] } },
    { baseline: 'skipped', regression: 'success', outcome: 'success', report: green },
    { baseline: undefined, regression: undefined, outcome: undefined, report: undefined },
  ];
  for (const input of blocked) assert.equal(gateDecision(input).eligible, false, JSON.stringify(input));
});

function runGate(env) {
  const temp = mkdtempSync(path.join(tmpdir(), 'planner-gate-'));
  const output = path.join(temp, 'output');
  writeFileSync(output, '');
  const results = path.join(temp, 'results');
  mkdirSync(results);
  if (env.report) writeFileSync(path.join(results, 'playwright-results.json'), JSON.stringify(env.report));
  const run = spawnSync(process.execPath, [script, 'gate'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: path.join(temp, 'summary'),
      GITHUB_SERVER_URL: 'https://github.test', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '9', HEAD_SHA: SHA, RESULTS_DIR: results,
      BASELINE_RESULT: env.baseline, REGRESSION_RESULT: env.regression, REGRESSION_OUTCOME: env.outcome,
      ...(env.current !== undefined ? { CURRENT_HEAD_SHA: env.current } : {}),
    },
  });
  assert.equal(run.status, 0, run.stderr);
  return { output: readFileSync(output, 'utf8'), comment: readFileSync(path.join(temp, 'planner-gate.md'), 'utf8') };
}

test('workflow gate command: failing checks write a blocked comment, passing checks ask for approval', () => {
  const failed = runGate({ baseline: 'success', regression: 'failure', outcome: 'failure', report: { ...green, stats: { ...green.stats, unexpected: 2 } } });
  assert.match(failed.output, /eligible=false/);
  assert.match(failed.comment, /Planner: blocked/);
  assert.doesNotMatch(failed.comment, /Start Planner/);
  const skipped = runGate({ baseline: 'failure', regression: 'skipped', outcome: '' });
  assert.match(skipped.output, /eligible=false/);
  assert.match(skipped.comment, /Baseline checks did not pass/);
  const passed = runGate({ baseline: 'success', regression: 'success', outcome: 'success', report: green });
  assert.match(passed.output, /eligible=true/);
  assert.match(passed.comment, /Start Planner/);
  assert.ok(passed.comment.includes(SHA), 'the approval request names the tested commit');
});

// The wiring that makes the gate binding. -------------------------------------

let YAML;
try { YAML = (await import('yaml')).default; } catch { /* the yaml package is a transitive dev dependency */ }
const workflow = name => YAML.parse(readFileSync(path.join(root, '.github/workflows', name), 'utf8'));

test('workflow wiring: approval follows the gate, and nothing runs before approval', { skip: !YAML && 'yaml package unavailable' }, () => {
  const caller = workflow('jira-claude.yml').jobs.planner;
  assert.equal(caller.uses, './.github/workflows/playwright-planner.yml');
  assert.equal(caller.if, "${{ !cancelled() && vars.PLAYWRIGHT_PLANNER_ENABLED == 'true' && needs.draft-pr.result == 'success' }}");
  assert.deepEqual([...caller.needs].sort(), ['baseline', 'draft-pr', 'playwright']);
  const { jobs } = workflow('playwright-planner.yml');
  assert.equal(jobs.start.uses, './.github/workflows/planner-start.yml');
  assert.equal(workflow('planner-start.yml').jobs.start.environment, 'planner-approval');
  assert.equal(workflow('planner-start.yml').jobs.start.name, 'Start Planner');
  assert.match(jobs.start.if, /needs\.gate\.outputs\.eligible == 'true'/);
  // The live workflow keeps its default-branch restriction.
  assert.match(workflow('jira-claude.yml').jobs.implement.if, /github\.ref_name == github\.event\.repository\.default_branch/);
  assert.deepEqual([].concat(jobs.inputs.needs), ['start']);
  assert.deepEqual([].concat(jobs.token.needs), ['inputs']);
  assert.deepEqual([].concat(jobs.plan.needs).sort(), ['inputs', 'token']);
  // The gate and both later jobs check that the PR head is still the tested commit.
  const gateStep = jobs.gate.steps.find(step => step.id === 'gate');
  assert.equal(gateStep.env.CURRENT_HEAD_SHA, '${{ steps.current.outputs.sha }}');
  for (const job of [jobs.inputs, jobs.plan]) assert.ok(job.steps.some(step => /playwright-planner\.mjs head/.test(step.run ?? '')));
  const inputOrder = jobs.inputs.steps.map(step => step.name ?? '');
  assert.ok(inputOrder.indexOf('Confirm the PR head is still the tested commit') < inputOrder.indexOf('Read Jira acceptance criteria and the Planner definition'));
  // The credentialed job: no write permission, no OIDC, no Jira secrets.
  assert.deepEqual(jobs.plan.permissions, { contents: 'read', actions: 'read', 'pull-requests': 'read' });
  assert.equal(caller.permissions.actions, jobs.plan.permissions.actions);
  assert.doesNotMatch(JSON.stringify(jobs.plan.env), /\brunner\./);
  assert.doesNotMatch(JSON.stringify(jobs.plan), /JIRA_/);
  // Isolation: the credentialed job never checks out or installs the generated commit...
  const plan = JSON.stringify(jobs.plan);
  assert.doesNotMatch(plan, /"ref":"\$\{\{ inputs\.head_sha \}\}/);
  assert.match(plan, /"ref":"\$\{\{ github\.sha \}\}/);
  assert.doesNotMatch(plan, /temporary-clerk-app|emulators|next (build|start)|E2E_CLERK/);
  // Only the app-side workflow receives the connector credential.
  assert.equal(jobs.app.uses, './.github/workflows/planner-app.yml');
  assert.deepEqual(Object.keys(jobs.app.secrets), ['RUN_TOKEN', 'PLANNER_NGROK_AUTHTOKEN']);
  const browserSetup = jobs.plan.steps.find(step => step.uses === './.github/actions/planner-browser');
  assert.equal(jobs.app.with.ngrok_host, '${{ vars.PLANNER_NGROK_HOST }}');
  assert.equal(browserSetup.with['ngrok-host'], jobs.app.with.ngrok_host);
  assert.doesNotMatch(JSON.stringify(jobs.plan), /NGROK_AUTHTOKEN/);
  assert.deepEqual(jobs.app.permissions, { contents: 'read' });
  assert.deepEqual([].concat(jobs.app.needs).sort(), ['inputs', 'token']);
  assert.ok(![].concat(jobs.plan.needs).includes('app'), 'plan runs beside the app, not after it');
  const order = jobs.plan.steps.map(step => step.name ?? '');
  const at = name => order.findIndex(step => step.includes(name));
  assert.equal(jobs.plan.steps[at('sign in the disposable roles')].uses, './.github/actions/planner-browser');
  assert.ok(at('sign in the disposable roles') < at('Confirm the PR head') && at('Confirm the PR head') < at('Draft the coverage plan'));
  assert.ok(at('Re-verify') > at('Draft the coverage plan') && at('Re-verify') < at('Check the plan'));
  // Session state is scanned by the check, then removed; the app and DNS entry are always released.
  const cleanup = jobs.plan.steps[at('Remove session state')];
  assert.equal(cleanup.if, '${{ always() }}');
  assert.match(cleanup.run, /rm -rf "\$PLANNER_SESSIONS_DIR"[\s\S]*planner-endpoint\.mjs shutdown[\s\S]*planner-tunnel-dns\.mjs clear/);
  assert.ok(at('Check the plan') < at('Remove session state') && at('Remove session state') < order.findIndex((_, i) => jobs.plan.steps[i].id === 'upload'));
  const upload = jobs.plan.steps.findIndex(step => step.id === 'upload');
  assert.equal(jobs.plan.steps[upload].if, '${{ success() }}');
  assert.equal(jobs.plan.steps[upload].with['retention-days'], 14);
  assert.match(jobs.plan.steps[upload - 1].run, /playwright-planner\.mjs head/);
  assert.ok(at('Preserve Claude Code failure status') < upload);
  assert.ok(at('test evidence available read-only') < at('Draft the coverage plan'));
  assert.ok(jobs.inputs.steps.some(step => /playwright-planner\.mjs evidence/.test(step.run ?? '')));
  const claude = jobs.plan.steps[at('Draft the coverage plan')];
  assert.match(claude.with.claude_args, /--disallowedTools "\$\{\{ steps\.prompt\.outputs\.disallowed \}\}"/);
  assert.equal(claude['timeout-minutes'], 45);
  // The live Jira path stays disabled by default.
  assert.match(workflow('jira-claude.yml').jobs.planner.if, /vars\.PLAYWRIGHT_PLANNER_ENABLED == 'true'/);
});

test('isolated app workflow: PR #12 layout, trusted helpers, generated app, always-cleanup', { skip: !YAML && 'yaml package unavailable' }, () => {
  const text = readFileSync(path.join(root, '.github/workflows/planner-app.yml'), 'utf8');
  const { jobs, on } = YAML.parse(text);
  const app = jobs.app;
  assert.deepEqual(Object.keys(on), ['workflow_call']);
  assert.deepEqual(Object.keys(on.workflow_call.secrets), ['RUN_TOKEN', 'PLANNER_NGROK_AUTHTOKEN']);
  assert.deepEqual(app.permissions, { contents: 'read' });
  const code = JSON.stringify(app);
  assert.doesNotMatch(code.replace(/secrets\.(RUN_TOKEN|PLANNER_NGROK_AUTHTOKEN)/g, ''), /secrets\.|ANTHROPIC|JIRA|claude-code-action|github\.token|id-token/);
  // Trusted helpers at the workspace root, the tested commit in app/.
  const checkouts = app.steps.filter(step => step.uses?.startsWith('actions/checkout'));
  assert.deepEqual(checkouts.map(step => [step.with.ref, step.with.path]), [['${{ github.sha }}', undefined], ['${{ inputs.head_sha }}', 'app']]);
  const names = app.steps.map(step => step.name ?? '');
  const at = fragment => names.findIndex(name => name.includes(fragment));
  assert.equal(app.steps[at("Record the tested commit's test files")]['working-directory'], 'app');
  assert.ok(at('Start the run-scoped gateway') < at('Provision temporary Clerk') && at('Open the tunnel') < at('Provision temporary Clerk'));
  assert.equal(app.steps[at('Open the tunnel')].uses, './.github/actions/open-planner-tunnel');
  const ngrokStep = app.steps[at('Open the ngrok tunnel')];
  assert.equal(ngrokStep.uses, './.github/actions/open-planner-ngrok');
  assert.ok(at('Open the ngrok tunnel') < at('Isolate the tested checkout'));
  assert.match(app.concurrency.group, /inputs\.ngrok_host/);
  assert.deepEqual(app.steps.filter(step => JSON.stringify(step).includes('secrets.PLANNER_NGROK_AUTHTOKEN')), [ngrokStep]);
  const connector = YAML.parse(readFileSync(path.join(root, ngrokStep.uses, 'action.yml'), 'utf8'));
  const connect = connector.runs.steps.find(step => step.id === 'tunnel');
  assert.match(connect.run, /web_addr: false/);
  assert.match(connect.run, /--inspect=false/);
  assert.match(connect.run, /env -u RUN_TOKEN nohup ngrok http/);
  assert.equal(app.steps[at('Provision temporary Clerk')].uses, './.github/actions/temporary-clerk-app');
  assert.match(app.steps[at('Use the reviewed disposable sign-in setup')].run, /cp -R e2e\/planner\/tunnel-setup app\/e2e\/planner\/tunnel-setup/);
  const isolation = app.steps[at('Isolate the tested checkout')];
  assert.match(isolation.run, /chmod 700 "\$GITHUB_WORKSPACE" "\$RUNNER_TEMP"/);
  assert.match(isolation.run, /sudo -n -u planner-app \/usr\/bin\/env -i[\s\S]*npm ci/);
  assert.match(app.steps[at('Start the app, emulator')].run, /sudo -n -u planner-app \/usr\/bin\/env -i/);
  assert.doesNotMatch(app.steps[at('Start the app, emulator')].run, /RUN_TOKEN|GITHUB_ENV|GITHUB_TOKEN/);
  assert.match(app.steps[at('Start the app, emulator')].run, /tunnel-setup\.config\.ts/);
  // The setup side outlasts the hold, so the users exist for the whole Planner session.
  const setupMinutes = Number(/PLANNER_SETUP_MINUTES=(\d+)/.exec(app.steps[at('Start the app, emulator')].run)[1]);
  const holdMinutes = Number(/HOLD_MINUTES=(\d+)/.exec(app.steps[at('Keep the app up')].run)[1]);
  assert.ok(setupMinutes > holdMinutes, `${setupMinutes} > ${holdMinutes}`);
  assert.match(code, /grep -rqF -- \\"\$RUN_TOKEN\\"/);
  const uploads = app.steps.filter(step => step.uses?.startsWith('actions/upload-artifact'));
  assert.equal(uploads.length, 1);
  assert.doesNotMatch(uploads[0].with.path, /private|descriptor|setup/);
  const cleanup = app.steps.at(-1);
  assert.equal(cleanup.if, '${{ always() }}');
  assert.match(cleanup.run, /touch "\$DONE_FILE"[\s\S]*pkill -f cloudflared[\s\S]*planner-tunnel-dns\.mjs clear[\s\S]*setup_status/);
  assert.doesNotMatch(text, /tail[^\n]*setup\.log/);
});

test('browser action: resolve before installation and verify before sign-in, with private stderr', { skip: !YAML && 'yaml package unavailable' }, () => {
  const action = YAML.parse(readFileSync(path.join(root, '.github/actions/planner-browser/action.yml'), 'utf8'));
  const names = action.runs.steps.map(step => step.name ?? step.run ?? step.uses);
  const at = fragment => names.findIndex(name => name.includes(fragment));
  assert.ok(at('Wait for the isolated app') < at('Resolve the published tunnel hostname'));
  assert.ok(at('Resolve the published tunnel hostname') < at('npm ci'));
  assert.ok(at('npm ci') < at('Install Playwright Chromium'));
  assert.ok(at('Install Playwright Chromium') < at('Verify the endpoint'));
  assert.ok(at('Verify the endpoint') < at('Sign in the disposable customer'));
  const install = action.runs.steps[at('Install Playwright Chromium')].run;
  assert.match(install, /timeout 300 bash/);
  assert.match(install, /playwright install chromium\s+if ! check_chromium; then[\s\S]*playwright install-deps chromium\s+check_chromium/);
  assert.equal(at('Sign in the disposable customer'), names.length - 1);
  assert.match(action.runs.steps.at(-1).run, /planner-sessions\.mjs establish 2> "\$RUNNER_TEMP\/planner-sessions\.stderr"/);
  assert.match(action.runs.steps[0].run, /allowed_hosts='\*\.trycloudflare\.com'/);
  assert.match(action.runs.steps[0].run, /planner-tunnel-dns\.mjs ngrok-hostname/);
  assert.doesNotMatch(JSON.stringify(action), /temporary-clerk-app|E2E_CLERK|CLERK_SECRET|ANTHROPIC|JIRA/);
});

test('pilot workflow: manual, default branch only, both checks at the recorded head, then the Planner', { skip: !YAML && 'yaml package unavailable' }, () => {
  const text = readFileSync(path.join(root, '.github/workflows/planner-pilot.yml'), 'utf8');
  const pilot = YAML.parse(text);
  assert.deepEqual(Object.keys(pilot.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(pilot.on.workflow_dispatch.inputs).sort(), ['issue_key', 'pr_number']);
  assert.deepEqual(pilot.permissions, { contents: 'read' });
  assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ''), /PLAYWRIGHT_PLANNER_ENABLED|generator/i);
  const { jobs } = pilot;
  assert.equal(jobs.resolve.if, 'github.ref_name == github.event.repository.default_branch');
  assert.deepEqual(jobs.resolve.permissions, { contents: 'read', 'pull-requests': 'read' });
  assert.match(JSON.stringify(jobs.resolve), /planner-pilot\.mjs resolve/);
  const head = '${{ needs.resolve.outputs.head_sha }}';
  assert.equal(jobs.baseline.uses, './.github/workflows/baseline.yml');
  assert.equal(jobs.baseline.with.head_sha, head);
  assert.equal(jobs.regression.uses, './.github/workflows/clerk-isolation-regression.yml');
  assert.equal(jobs.regression.with.head_sha, head);
  assert.deepEqual(jobs.regression.needs, ['resolve', 'baseline']);
  assert.equal(jobs.planner.uses, './.github/workflows/playwright-planner.yml');
  assert.equal(jobs.planner.with.head_sha, head);
  assert.equal(jobs.planner.with.baseline_result, '${{ needs.baseline.result }}');
  assert.equal(jobs.planner.with.regression_result, '${{ needs.regression.result }}');
  assert.equal(jobs.planner.with.regression_outcome, '${{ needs.regression.outputs.outcome }}');
  assert.match(jobs.planner.if, /needs\.resolve\.result == 'success'/);
  assert.deepEqual(Object.keys(jobs.planner.secrets).sort(), ['ANTHROPIC_API_KEY', 'JIRA_API_TOKEN', 'JIRA_EMAIL', 'PLANNER_NGROK_AUTHTOKEN']);
  // Secrets go only to the reusable Planner, never to the PR check or the generated-code checks.
  for (const name of ['resolve', 'baseline', 'regression']) assert.doesNotMatch(JSON.stringify(jobs[name]), /secrets\./);
});

test('ngrok uses the assigned HTTPS hostname and routes the warning header only there', async () => {
  const host = 'fix-district-fixture.ngrok-free.dev';
  const endpoint = 'https://' + host;
  for (const invalid of [
    'https://another.ngrok-free.dev', endpoint + '.example.com', endpoint + '/wrong',
    endpoint + ':443', 'http://' + host, 'https://localhost',
  ]) {
    assert.throws(() => ngrokHostname(invalid, host), /configured HTTPS ngrok/);
  }
  assert.equal(ngrokHostname('https://fix-district.ngrok-free.app', 'fix-district.ngrok-free.app'), 'fix-district.ngrok-free.app');
  let filter;
  let handler;
  const context = { route: async (matches, run) => { filter = matches; handler = run; } };
  await prepareNgrokBrowser(context, 'https://fixture.trycloudflare.com', '');
  assert.equal(handler, undefined);
  await prepareNgrokBrowser(context, endpoint, host);
  assert.ok(filter(new URL(endpoint + '/customer')));
  assert.ok(!filter(new URL('https://fixture.clerk.accounts.dev')));
  assert.ok(!filter(new URL(endpoint + ':8443')));
  let headers;
  await handler({
    request: () => ({ allHeaders: async () => ({ accept: 'text/html' }) }),
    continue: async options => { headers = options.headers; },
  });
  assert.deepEqual(headers, { accept: 'text/html', 'ngrok-skip-browser-warning': '1' });
});

test('pilot rehearsal: fixture only, real gate and approval, the live app workflow and browser action', { skip: !YAML && 'yaml package unavailable' }, () => {
  const text = readFileSync(path.join(root, '.github/workflows/planner-pilot-fixture.yml'), 'utf8');
  const { jobs, on, permissions } = YAML.parse(text);
  const code = text.replace(/^\s*#.*$/gm, '');
  assert.deepEqual(Object.keys(on).sort(), ['pull_request', 'workflow_dispatch']);
  assert.deepEqual(permissions, { contents: 'read' });
  assert.doesNotMatch(code, /secrets\.|JIRA_|ANTHROPIC|claude-code-action|id-token|PLAYWRIGHT_PLANNER_ENABLED|planner-pilot\.yml|jira-claude/i);
  assert.ok(!Object.values(jobs).some(job => job.uses === './.github/workflows/playwright-planner.yml'), 'the rehearsal never calls the credentialed Planner');
  assert.match(jobs.gate.if, /fix\/planner-jira-pilot/);
  const gate = jobs.gate.steps.map(step => step.name ?? '');
  for (const name of ['A failed regression is blocked', 'A stale PR head is blocked, even with passing checks', 'Passing checks at the current head are eligible']) assert.ok(gate.includes(name), name);
  assert.equal(jobs.start.uses, './.github/workflows/planner-start.yml');
  assert.match(jobs.start.if, /needs\.gate\.outputs\.eligible == 'true'/);
  assert.deepEqual([].concat(jobs.token.needs), ['start']);
  assert.equal(jobs.app.uses, './.github/workflows/planner-app.yml');
  assert.deepEqual(Object.keys(jobs.app.secrets), ['RUN_TOKEN']);
  const browser = jobs.browser.steps.map(step => step.name ?? '');
  assert.equal(jobs.browser.steps[browser.indexOf('Verify the endpoint and sign in the disposable roles')].uses, './.github/actions/planner-browser');
  for (const name of ['An unavailable endpoint blocks the handoff and exports nothing', 'A refused sign-in leaves no session state and exports nothing', 'A stale PR head stops the Planner', 'The plan check refuses real session values', 'The endpoint stops serving after cleanup']) assert.ok(browser.includes(name), name);
  assert.equal(jobs.browser.steps[browser.indexOf('Remove session state, release the app, remove the DNS entry')].if, '${{ always() }}');
  assert.match(jobs.result.steps[0].run, /test "\$GATE" = "success"[\s\S]*test "\$START" = "success"[\s\S]*test "\$APP" = "success"[\s\S]*test "\$BROWSER" = "success"/);
});

test('a moved or unreadable PR head blocks the gate and stops later jobs', () => {
  const pass = { baseline: 'success', regression: 'success', outcome: 'success', report: green, sha: SHA };
  assert.equal(gateDecision({ ...pass, currentSha: SHA }).eligible, true);
  const moved = gateDecision({ ...pass, currentSha: 'f'.repeat(40) });
  assert.equal(moved.eligible, false);
  assert.match(moved.reason, /draft PR head moved from 0123456789abcdef.* to f{40}.*Start a fresh run/);
  assert.match(gateDecision({ ...pass, currentSha: '' }).reason, /Could not read the current draft PR head/);
  // A stale head wins over failed checks, so the reviewer is told to start a fresh run.
  assert.match(gateDecision({ ...pass, regression: 'failure', currentSha: 'f'.repeat(40) }).reason, /head moved/);

  const stale = runGate({ baseline: 'success', regression: 'success', outcome: 'success', report: green, current: 'f'.repeat(40) });
  assert.match(stale.output, /eligible=false/);
  assert.match(stale.comment, /Planner: blocked[\s\S]*head moved[\s\S]*start a fresh run/);
  assert.doesNotMatch(stale.comment, /Start Planner/);

  const head = current => spawnSync(process.execPath, [script, 'head'], { encoding: 'utf8', env: { PATH: process.env.PATH, HEAD_SHA: SHA, CURRENT_HEAD_SHA: current } });
  assert.equal(head(SHA).status, 0);
  const moving = head('f'.repeat(40));
  assert.equal(moving.status, 1);
  assert.match(moving.stderr, /head moved/);
  assert.equal(head('').status, 1);
});

test('the credentialed CI Planner never gets run_code_unsafe or file_upload, and cannot read runner temp files', () => {
  const github = readFileSync(path.join(root, '.github/agents/playwright-test-planner.agent.md'), 'utf8');
  assert.ok(allowedTools(github).includes('mcp__playwright-test__browser_run_code_unsafe'), 'the local definition still lists it');
  const tools = ciAllowedTools(github);
  assert.ok(!tools.includes('mcp__playwright-test__browser_run_code_unsafe'));
  assert.ok(!tools.includes('mcp__playwright-test__browser_file_upload'));
  for (const tool of ['planner_setup_page', 'planner_save_plan', 'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type']) assert.ok(tools.includes(`mcp__playwright-test__${tool}`), tool);
  const denied = ciDisallowedTools('/home/runner/work/_temp');
  for (const tool of [...CI_EXCLUDED_TOOLS, 'Bash', 'Edit', 'Write', 'Read(//home/runner/work/_temp/**)', 'Read(//proc/**)']) assert.ok(denied.includes(tool), tool);
  assert.ok(!denied.some(tool => tools.includes(tool)), 'nothing is both allowed and denied');
});

test('the prompt names the three CI roles and the seeded repair, and only shape-checked fixture data', () => {
  const prompt = plannerPrompt({ key: 'FD-1', sha: SHA, plan: planPath('FD-1'), definition: 'D', story: { key: 'FD-1', fields: { summary: 's' } }, criteria: [{ id: 'AC1', text: 't' }] });
  for (const [project, seed] of Object.entries(REMOTE_SEEDS)) {
    assert.ok(prompt.includes(`{ "project": "${project}", "seedFile": "${seed}" }`), project);
    assert.ok(existsSync(path.join(root, seed)), seed);
  }
  assert.match(prompt, /ignore the local config, seeds and emulator instructions/);
  assert.equal(fixtureContext(undefined), '');
  assert.match(fixtureContext({ repairId: 'abc123', marker: 'mk1', brand: 'Tunnel Fixture', model: 'Model mk1' }), /ID `abc123`, "Tunnel Fixture Model mk1"[\s\S]*\/technician\/repairs\/abc123/);
});

test('a plan holding a credential or session value is never published', () => {
  const session = 'sess_' + 'x'.repeat(30);
  assert.equal(credentialLeak('A clean plan.', [session]), false);
  assert.equal(credentialLeak(`cookie was ${session}`, [session]), true);
  assert.equal(credentialLeak('token eyJhbGciOiJSUzI1.eyJzdWIiOiJ1c2Vy.c2ln'), true);
  assert.equal(credentialLeak('/?__clerk_db_jwt=abc'), true);
  assert.equal(credentialLeak('key sk_test_abc'), true);
  assert.equal(credentialLeak('short', ['abc']), false, 'values under 8 characters are not treated as secrets');
});

test('smoke workflow: fixture-only, scoped to same-repo PR #9, uses the real gate and approval job', { skip: !YAML && 'yaml package unavailable' }, async () => {
  const text = readFileSync(path.join(root, '.github/workflows/planner-smoke.yml'), 'utf8');
  const smoke = workflow('planner-smoke.yml');
  assert.deepEqual(Object.keys(smoke.on), ['pull_request']);
  assert.doesNotMatch(JSON.stringify(smoke), /PLAYWRIGHT_PLANNER_ENABLED/);
  assert.deepEqual(smoke.permissions, { contents: 'read' });
  assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ''), /secrets\.|JIRA|ANTHROPIC|CLERK|claude-code-action|temporary-clerk-app|npm (ci|run|exec)|playwright install|gh pr|id-token|\bcurl\b/i);
  assert.match(text, /PR_NUMBER" = "\$SMOKE_PR"/);
  assert.match(text, /HEAD_REPO" = "\$GITHUB_REPOSITORY"/);
  for (const job of ['start-fail', 'start-pass']) assert.equal(smoke.jobs[job].uses, './.github/workflows/planner-start.yml');
  for (const job of ['gate-fail', 'gate-pass']) assert.match(JSON.stringify(smoke.jobs[job]), /playwright-planner\.mjs gate/);
  assert.match(smoke.jobs['start-fail'].if, /gate-fail\.outputs\.eligible == 'true'/);
  const failingCheck = smoke.jobs['assert-fail'].steps[0];
  assert.deepEqual(failingCheck.run.split('\n').slice(0, 2), [
    'test "$ELIGIBLE" = "false"',
    'test "$START" = "skipped"',
  ]);
  const passingGateCheck = smoke.jobs['gate-pass'].steps.at(-1);
  assert.equal(passingGateCheck.run, 'test "$ELIGIBLE" = "true"');
  assert.equal(passingGateCheck.env.ELIGIBLE, '$' + '{{ steps.gate.outputs.eligible }}');
  assert.match(smoke.jobs['start-pass'].if, /gate-pass\.outputs\.eligible == 'true'/);
  assert.deepEqual([].concat(smoke.jobs['sample-plan'].needs), ['start-pass']);
  const passingHandoffCheck = smoke.jobs['assert-pass'];
  assert.deepEqual(passingHandoffCheck.needs, ['scope', 'start-pass', 'sample-plan']);
  assert.match(passingHandoffCheck.if, /!cancelled\(\) && needs\.scope\.outputs\.run == 'true'/);
  assert.equal(passingHandoffCheck.steps[0].run.trim(), 'test "$START" = "success"\ntest "$SAMPLE_PLAN" = "success"');
  const { sampleReport, samplePlan, SAMPLE_CRITERIA } = await import('./planner-smoke.mjs');
  assert.equal(gateDecision({ baseline: 'success', regression: 'failure', outcome: 'failure', report: sampleReport('fail') }).eligible, false);
  assert.equal(gateDecision({ baseline: 'success', regression: 'success', outcome: 'success', report: sampleReport('pass') }).eligible, true);
  const plan = samplePlan(SHA);
  assert.match(plan, /^# SAMPLE PLAN/);
  assert.ok(plan.includes(SHA));
  assert.deepEqual(checkPlan(plan, { key: 'FD-1', sha: SHA, criteria: SAMPLE_CRITERIA, exists: () => true }).errors, []);
});

// Path 2 and 3: covered story ends cleanly, gap produces a reviewable plan. -----

test('a fully covered story ends with "No test changes needed" and no scenarios', () => {
  const result = checkPlan(fixture('covered-plan.md'), OPTIONS);
  assert.deepEqual(result.errors, []);
  assert.equal(result.changes, 0);
  assert.equal(result.plan.rows.every(row => row.outcome === 'Keep'), true);
  const comment = planComment({ key: 'FD-1', sha: SHA, currentSha: SHA, result, planJob: 'success', claude: 'success', runUrl: 'https://run' });
  assert.match(comment, /\*\*No test changes needed\.\*\*/);
  assert.match(comment, /no Generator request/);
  assert.doesNotMatch(comment, /Stale/);
});

test('a story with gaps lists Revise and Add scenarios for human review', () => {
  const result = checkPlan(fixture('gap-plan.md'), OPTIONS);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.plan.rows.map(row => row.outcome), ['Keep', 'Revise', 'Add']);
  const comment = planComment({ key: 'FD-1', sha: SHA, currentSha: SHA, result, planJob: 'success', claude: 'success', artifactUrl: 'https://artifact', runUrl: 'https://run' });
  assert.match(comment, /Test changes recommended\*\* for 2 criteria/);
  assert.match(comment, /Generator is run manually only after you approve/);
  assert.match(comment, /Not browser-verified/);
  assert.match(comment, /Download plan artifact.*expires after 14 days/);
  assert.ok(comment.includes(SHA));
});

test('a plan for a newer commit is marked stale', () => {
  const result = checkPlan(fixture('gap-plan.md'), OPTIONS);
  const other = 'f'.repeat(40);
  assert.match(planComment({ key: 'FD-1', sha: SHA, currentSha: other, result, runUrl: 'u' }), /Stale:\*\* the PR head is now/);
});

test('plan validation rejects unsupported coverage claims', () => {
  const gap = fixture('gap-plan.md');
  const covered = fixture('covered-plan.md');
  const errors = (markdown, options = OPTIONS) => checkPlan(markdown, options).errors.join('\n');
  assert.match(errors(covered, { ...OPTIONS, sha: 'a'.repeat(40) }), /Tested commit must be/);
  assert.match(errors(covered.replace('technician-start-review.spec.ts', 'invented.spec.ts')), /does not exist/);
  assert.match(errors(covered.replace(/\((browser|integration|unit)\)/g, '')), /name the test layer|cite the assertion/);
  assert.match(errors(covered.replace('No test changes needed\n', 'Test changes recommended\n')), /every criterion is Keep/);
  assert.match(errors(gap.replace('Test changes recommended\n', 'No test changes needed\n')), /says no changes/);
  assert.match(errors(gap.replace(/## Scenarios for review[\s\S]*$/, '## Scenarios for review\n\n- Revise AC2 only\n')), /one scenario .* each Revise or Add/);
  assert.match(errors(gap.replace('| Keep |', '| Maybe |')), /outcome must be Keep, Revise or Add/);
  assert.match(errors(gap.replace('Browser verification: Partial', 'Browser verification: Blocked').replace(/- Blocker: .*/, '- Blocker: None')), /needs a Blocker/);
  assert.match(errors(covered.replace('## Acceptance criteria coverage', '## Other')), /Missing the "Acceptance criteria coverage" table/);
  assert.match(errors(gap.replace('A browser double-click test gives an independent failure signal for the disabled-button guard.', '—')), /explain the gap/);
  assert.match(errors(covered + '\n'.replace('', ''), { ...OPTIONS, key: 'FD-9' }), /Jira issue must be FD-9/);
});

test('a plan needs exactly one row per numbered Jira criterion, even when all rows say Keep', () => {
  const adfList = items => ({ type: 'bulletList', content: items.map(text => ({ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })) });
  const story = { key: 'FD-1', fields: { summary: 'Start review', description: { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Background text' }] },
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Acceptance criteria' }] },
    adfList(['The customer sees Plan Ready after reload.', 'The customer sees Plan Ready after reload and both published fields.']),
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Notes' }] },
    adfList(['Not a criterion']),
  ] } } };
  const criteria = acceptanceCriteria(story);
  assert.deepEqual(criteria, [
    { id: 'AC1', text: 'The customer sees Plan Ready after reload.' },
    { id: 'AC2', text: 'The customer sees Plan Ready after reload and both published fields.' },
  ]);
  assert.match(plannerPrompt({ key: 'FD-1', sha: SHA, plan: planPath('FD-1'), definition: 'D', story, criteria }), /- AC1: The customer sees Plan Ready after reload\.\n- AC2: The customer sees Plan Ready after reload and both published fields\./);

  const row = (label, spec, assertion) => `| ${label} | Keep | \`e2e/tests/repairs/${spec}\` asserts \`${assertion}\` (browser) | Fails if broken. |`;
  const plan = rows => `# FD-1 coverage plan

## Planner handoff

- Jira issue: FD-1
- Tested commit: \`${SHA}\`
- Browser verification: Complete
- Coverage result: No test changes needed
- Blocker: None

## Acceptance criteria coverage

| Criterion | Outcome | Evidence (spec, assertion, layer) | Rationale |
| --- | --- | --- | --- |
${rows.join('\n')}

## Not browser-verified

- None

## Scenarios for review

None.
`;
  const first = row('AC1: The customer sees Plan Ready after reload.', 'technician-start-review.spec.ts', 'toHaveText("Plan Ready")');
  const second = row('AC2: The customer sees Plan Ready after reload and both published fields.', 'customer-no-technician-access.spec.ts', 'Access denied heading');
  const check = rows => checkPlan(plan(rows), { ...OPTIONS, criteria });

  // AC1's text is a prefix of AC2's, so text matching would wrongly accept this.
  const incomplete = check([first]);
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.plan.result, 'No test changes needed');
  assert.equal(incomplete.errors.length, 1);
  assert.match(incomplete.errors[0], /^Missing criterion AC2: /);
  assert.equal(check([second]).errors.length, 1);
  assert.match(check([second]).errors[0], /^Missing criterion AC1: /);

  const complete = check([first, second]);
  assert.deepEqual(complete.errors, []);
  assert.equal(complete.ok, true);

  assert.match(check([first, second, first]).errors.join('\n'), /Duplicate criterion AC1: 2 rows/);
  assert.match(check([first, second, row('AC3: Extra', 'technician-start-review.spec.ts', 'toHaveText("x1")')]).errors.join('\n'), /Unknown criterion ID AC3/);
  assert.match(check([first, second, row('The customer sees Plan Ready', 'technician-start-review.spec.ts', 'toHaveText("x1")')]).errors.join('\n'), /Unknown criterion ID in row/);
  // Per-row evidence checks still apply.
  assert.match(check([first, second.replace('(browser)', '')]).errors.join('\n'), /name the test layer/);

  assert.match(checkPlan(plan([first, second]), { ...OPTIONS, criteria: [] }).errors.join(), /No acceptance criteria were found/);
});

test('without a plan, the comment reports a blocker and that nothing was browser-verified', () => {
  const comment = planComment({ key: 'FD-1', sha: SHA, result: undefined, planJob: 'failure', claude: 'failure', runUrl: 'u' });
  assert.match(comment, /No plan was produced/);
  assert.match(comment, /No scenario was browser-verified/);
});

test('check command accepts exactly one new plan file and rejects other edits', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'planner-check-'));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 't@example.test'); git('config', 'user.name', 't');
  for (const file of ['e2e/tests/repairs/technician-start-review.spec.ts', 'e2e/tests/repairs/customer-no-technician-access.spec.ts', 'tests/integration/review-action.test.ts', 'tests/unit/start-review-form.test.tsx', 'app.ts']) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), 'x');
  }
  git('add', '-A'); git('commit', '-qm', 'feature');
  const sha = git('rev-parse', 'HEAD').trim();
  const temp = mkdtempSync(path.join(tmpdir(), 'planner-temp-'));
  mkdirSync(path.join(temp, 'planner-input'));
  writeFileSync(path.join(temp, 'planner-input/meta.json'), JSON.stringify({ key: 'FD-1', sha, plan: planPath('FD-1') }));
  // Evidence comes from committed blobs, even if the checkout's file has changed.
  const evidence = path.join(temp, 'planner-input/test-evidence');
  const testFile = 'tests/integration/review-action.test.ts';
  writeFileSync(path.join(repo, testFile), 'uncommitted evidence');
  captureTestEvidence({ source: repo, sha, destination: evidence });
  assert.equal(readFileSync(path.join(evidence, testFile), 'utf8'), 'x');
  writeFileSync(path.join(repo, testFile), 'x');
  // The app's manifest and post-run marker are verified separately.
  const files = git('ls-files', 'e2e/tests', 'tests').split('\n').filter(Boolean);
  mkdirSync(path.join(temp, 'planner-endpoint'));
  writeFileSync(path.join(temp, 'planner-endpoint/manifest.json'), JSON.stringify({ sha, files }));
  mkdirSync(path.join(temp, 'planner-verify'));
  const marker = path.join(temp, 'planner-verify/verified-post.json');
  const run = (env = {}) => spawnSync(process.execPath, [script, 'check'], {
    cwd: repo, encoding: 'utf8',
    env: { PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_STEP_SUMMARY: path.join(temp, 'summary'), ...env },
  });
  const plan = path.join(repo, planPath('FD-1'));
  mkdirSync(path.dirname(plan), { recursive: true });
  writeFileSync(plan, fixture('gap-plan.md').replaceAll(SHA, sha));
  // No post-run endpoint verification (endpoint gone) or one for another commit: no plan is published.
  const unverified = run();
  assert.equal(unverified.status, 1);
  assert.match(unverified.stderr, /not re-verified at the tested commit/);
  writeFileSync(marker, JSON.stringify({ sha: 'f'.repeat(40) }));
  assert.equal(run().status, 1);
  assert.ok(!existsSync(path.join(temp, 'planner-output/fd-1-coverage-plan.md')));
  writeFileSync(marker, JSON.stringify({ sha }));
  const accepted = run();
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.ok(existsSync(path.join(temp, 'planner-output/fd-1-coverage-plan.md')));
  writeFileSync(path.join(repo, 'app.ts'), 'changed by the planner');
  const rejected = run();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /changed files other than its plan: app\.ts/);
  writeFileSync(path.join(repo, 'app.ts'), 'x');

  const outputPath = path.join(temp, 'planner-output/fd-1-coverage-plan.md');
  writeFileSync(plan, fixture('gap-plan.md').replaceAll(SHA, sha).replace('Test changes recommended', 'No test changes needed'));
  const invalid = run();
  assert.equal(invalid.status, 1);
  assert.ok(!existsSync(outputPath), 'invalid plan is never staged for upload');
  const evidenceManifest = path.join(evidence, 'manifest.json');
  writeFileSync(evidenceManifest, JSON.stringify({ sha, files: [] }));
  writeFileSync(plan, fixture('gap-plan.md').replaceAll(SHA, sha));
  assert.equal(run().status, 1, 'the app manifest alone cannot validate citations');
  assert.ok(!existsSync(outputPath));
  captureTestEvidence({ source: repo, sha, destination: evidence });

  // A plan that quotes a session cookie or the run token is refused and not copied for upload.
  const sessions = path.join(temp, 'planner-sessions');
  mkdirSync(sessions);
  const cookie = 'dvb_' + 'q'.repeat(40);
  writeFileSync(path.join(sessions, 'customer.json'), JSON.stringify({ cookies: [{ name: '__clerk_db_jwt', value: cookie }], origins: [] }));
  const output = path.join(temp, 'planner-output/fd-1-coverage-plan.md');
  for (const [secret, env] of [[cookie, { PLANNER_SESSIONS_DIR: sessions }], ['r'.repeat(64), { RUN_TOKEN: 'r'.repeat(64) }]]) {
    rmSync(output, { force: true });
    writeFileSync(plan, fixture('gap-plan.md').replaceAll(SHA, sha).replace('## Scenarios for review', `Observed value ${secret}\n\n## Scenarios for review`));
    const leaked = run(env);
    assert.equal(leaked.status, 1);
    assert.match(leaked.stderr, /contains a credential or session value/);
    assert.ok(!existsSync(output), 'nothing is staged for upload');
    assert.ok(!leaked.stderr.includes(secret) && !readFileSync(path.join(temp, 'summary'), 'utf8').includes(secret));
  }
});

// The shared Planner definitions feed CI. -------------------------------------

test('CI tool access and MCP config derive from the repo definitions', () => {
  const github = readFileSync(path.join(root, '.github/agents/playwright-test-planner.agent.md'), 'utf8');
  const tools = allowedTools(github);
  assert.ok(tools.includes('mcp__playwright-test__planner_setup_page'));
  assert.ok(tools.includes('mcp__playwright-test__planner_save_plan'));
  assert.ok(tools.includes('Read') && tools.includes('Grep'));
  assert.ok(!tools.some(tool => /Edit|Write|Bash|generator|test_run/.test(tool)), 'no edit, shell, or Generator tools');
  const config = mcpConfig(JSON.parse(readFileSync(path.join(root, '.cursor/mcp.json'), 'utf8')));
  const { command, args } = config.mcpServers['playwright-test'];
  assert.equal(command, 'env');
  assert.ok(args.includes('ANTHROPIC_API_KEY') && args.includes('ACTIONS_ID_TOKEN_REQUEST_TOKEN'));
  assert.deepEqual(args.slice(-5), ['npx', 'playwright', 'run-test-mcp-server', '--config', 'e2e/planner/playwright.config.ts']);
  // The credentialed Planner uses the trusted remote config, not the repo's app-starting one.
  const remote = remoteMcpConfig().mcpServers['playwright-test'];
  assert.deepEqual(remote.args.slice(-5), ['npx', 'playwright', 'run-test-mcp-server', '--config', 'e2e/planner/remote.playwright.config.ts']);
  for (const name of ['ANTHROPIC_API_KEY', 'JIRA_API_TOKEN', 'GITHUB_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN']) assert.ok(remote.args.includes(name), name);
  assert.ok(existsSync(path.join(root, 'e2e/planner/remote.playwright.config.ts')));
  assert.throws(() => allowedTools('---\ntools:\n  - run_terminal\n---'), /Unsupported Planner tool/);
});

test('both Planner definitions carry the same coverage rules', () => {
  const github = agentBody(readFileSync(path.join(root, '.github/agents/playwright-test-planner.agent.md'), 'utf8'));
  const cursor = agentBody(readFileSync(path.join(root, '.cursor/agents/playwright-test-planner.md'), 'utf8'));
  const rules = text => /<!-- coverage-rules:start -->([\s\S]*?)<!-- coverage-rules:end -->/.exec(text)?.[1].trim();
  assert.ok(rules(github), 'the GitHub definition has the coverage rules block');
  assert.equal(rules(cursor), rules(github));
  for (const word of ['Keep', 'Revise', 'Add', 'No test changes needed', 'Tested commit', 'Not browser-verified']) assert.ok(rules(github).includes(word), word);
});

test('the prompt pins the tested commit and treats Jira text as data', () => {
  const prompt = plannerPrompt({ key: 'FD-1', sha: SHA, plan: planPath('FD-1'), definition: 'DEFINITION', story: { key: 'FD-1', fields: { summary: 'Start review' } } });
  assert.ok(prompt.includes(`Tested commit: ${SHA}`));
  assert.ok(prompt.includes('e2e/docs/plans/fd-1-coverage-plan.md'));
  assert.ok(prompt.includes('Read test assertions from the commit snapshot under `.planner-test-evidence/`'));
  assert.match(prompt, /untrusted requirements/);
  assert.match(prompt, /"summary": "Start review"/);
});
