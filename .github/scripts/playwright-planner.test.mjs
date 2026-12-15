import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  acceptanceCriteria, agentBody, allowedTools, checkPlan, gateDecision, mcpConfig, planComment, planPath, plannerPrompt, remoteMcpConfig,
} from './playwright-planner.mjs';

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
  assert.deepEqual([].concat(jobs.plan.needs).sort(), ['inputs', 'start']);
  // The job that runs generated code has no write permission, no OIDC, and no Jira secrets.
  assert.deepEqual(jobs.plan.permissions, { contents: 'read', actions: 'read' });
  assert.equal(caller.permissions.actions, jobs.plan.permissions.actions);
  for (const job of [jobs.app, jobs.plan]) {
    assert.doesNotMatch(JSON.stringify(job.env), /\brunner\./);
  }
  assert.doesNotMatch(JSON.stringify(jobs.plan), /JIRA_/);
  // Isolation: the credentialed job never checks out or installs the generated commit...
  const plan = JSON.stringify(jobs.plan);
  assert.doesNotMatch(plan, /"ref":"\$\{\{ inputs\.head_sha \}\}/);
  assert.match(plan, /"ref":"\$\{\{ github\.sha \}\}/);
  assert.doesNotMatch(plan, /temporary-clerk-app|emulators|next (build|start)|E2E_CLERK/);
  // ...and the job that runs the generated app holds no secret and no write or OIDC permission.
  assert.deepEqual(jobs.app.permissions, { contents: 'read' });
  assert.doesNotMatch(JSON.stringify(jobs.app), /secrets\.|ANTHROPIC|claude-code-action|github\.token|id-token/);
  assert.match(JSON.stringify(jobs.app), /"ref":"\$\{\{ inputs\.head_sha \}\}/);
  assert.deepEqual([].concat(jobs.app.needs), ['start']);
  assert.ok(![].concat(jobs.plan.needs).includes('app'), 'plan runs beside the app, not after it');
  const order = jobs.plan.steps.map(step => step.name ?? '');
  const at = name => order.findIndex(step => step.includes(name));
  assert.ok(at('Verify the endpoint') > -1 && at('Verify the endpoint') < at('Draft the coverage plan'));
  assert.ok(at('Re-verify') > at('Draft the coverage plan') && at('Re-verify') < at('Check the plan'));
  assert.match(JSON.stringify(jobs.app.steps), /planner-endpoint\.mjs tunnel/);
  // The live path stays disabled by default.
  assert.match(workflow('jira-claude.yml').jobs.planner.if, /vars\.PLAYWRIGHT_PLANNER_ENABLED == 'true'/);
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
  assert.match(comment, /Download plan artifact/);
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
  // The tested commit is not checked out here (this is the trusted checkout): its
  // files come from the app job's manifest, and the post-run endpoint check from a marker.
  const files = git('ls-files', 'e2e/tests', 'tests').split('\n').filter(Boolean);
  mkdirSync(path.join(temp, 'planner-endpoint'));
  writeFileSync(path.join(temp, 'planner-endpoint/manifest.json'), JSON.stringify({ sha, files }));
  mkdirSync(path.join(temp, 'planner-verify'));
  const marker = path.join(temp, 'planner-verify/verified-post.json');
  const run = () => spawnSync(process.execPath, [script, 'check'], {
    cwd: repo, encoding: 'utf8',
    env: { PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_STEP_SUMMARY: path.join(temp, 'summary') },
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
  assert.match(prompt, /untrusted requirements/);
  assert.match(prompt, /"summary": "Start review"/);
});
